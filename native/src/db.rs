use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Statement};
use std::collections::HashSet;
use std::path::Path;
use thiserror::Error;

mod branch_prune;
mod call_graph;
#[cfg(test)]
mod cleanup_scaling_tests;
pub use branch_prune::*;
pub use call_graph::*;

#[derive(Error, Debug)]
pub enum DbError {
    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),
    #[error("Read-only database schema error: {0}")]
    ReadOnlySchema(String),
    #[error("Invalid transaction state: {0}")]
    TransactionState(String),
}

pub type DbResult<T> = Result<T, DbError>;

/// Schema version for migrations
const SCHEMA_VERSION: i32 = 8;

/// Maximum number of SQL bind parameters per query.
/// SQLite defaults to 999 (SQLITE_MAX_VARIABLE_NUMBER). We use 900 to stay safely under.
const SQL_BIND_PARAM_BATCH_SIZE: usize = 900;

/// Metadata key recording that the additive `branch_call_edges` overlay exists.
/// The overlay is not part of `SCHEMA_VERSION`, so readers that only accept
/// schema version 8 keep opening stores that a newer writer has upgraded.
/// Version 2 adds `branch_call_edges_stale` and the trigger that isolates
/// branches from writers that rewrite `call_edges` without the overlay.
/// Version 3 replaces that trigger so it never relies on a conflict clause and
/// also marks branches whose overlay diverges from a same-target legacy write.
/// Version 4 adds `branch_call_edges_pending_gc` and the delete triggers that
/// queue the overlay rows a `call_edges` or `branch_symbols` delete may orphan.
const BRANCH_CALL_EDGES_MARKER_KEY: &str = "branch_call_edges_version";
const BRANCH_CALL_EDGES_MARKER_VERSION: &str = "4";
/// The trigger that queues a branch's overlay rows for the edges of a symbol
/// that left the branch. `branch_call_edges_marker_is_current` compares the
/// store's copy with this text, so a store holding another definition gets this
/// one on its next writable open while the marker stays at 4: releases that
/// only check the marker and the trigger's name keep what they find and do not
/// put their own definition back.
///
/// CROSS JOIN fixes the join order. Left to choose, SQLite reads every overlay
/// row of the branch and looks up each one's edge, once per deleted symbol; in
/// this order it reads the deleted symbol's edges through `idx_call_edges_from`
/// and looks up each one's overlay row by primary key. The WHEN clause skips
/// the body for a branch without overlay rows, which is what the deletes that
/// drop a whole branch's overlay first leave.
const BRANCH_CALL_EDGES_MEMBER_DELETED_TRIGGER_SQL: &str = r#"CREATE TRIGGER branch_call_edges_member_deleted
AFTER DELETE ON branch_symbols
WHEN EXISTS (SELECT 1 FROM branch_call_edges WHERE branch = OLD.branch)
  OR EXISTS (SELECT 1 FROM branch_call_edges_stale WHERE branch = OLD.branch)
BEGIN
    INSERT OR IGNORE INTO branch_call_edges_pending_gc (branch, edge_id)
    SELECT bce.branch, bce.edge_id
    FROM call_edges ce
    CROSS JOIN branch_call_edges bce
    WHERE ce.from_symbol_id = OLD.symbol_id
      AND bce.branch = OLD.branch
      AND bce.edge_id = ce.id;
    INSERT OR IGNORE INTO branch_call_edges_pending_gc (branch, edge_id)
    SELECT st.branch, st.edge_id
    FROM call_edges ce
    CROSS JOIN branch_call_edges_stale st
    WHERE ce.from_symbol_id = OLD.symbol_id
      AND st.branch = OLD.branch
      AND st.edge_id = ce.id;
END"#;
/// Metadata key set when the queue is installed: rows that earlier writers
/// orphaned were never queued, so the next drain sweeps every branch once.
pub(crate) const BRANCH_CALL_EDGES_SWEEP_PENDING_KEY: &str = "branch_call_edges_sweep_pending";

pub(crate) fn run_batch_with_write_transaction<T, F>(
    conn: &mut Connection,
    operation: F,
) -> DbResult<T>
where
    F: FnOnce(&Connection) -> DbResult<T>,
{
    if conn.is_autocommit() {
        let tx = conn.transaction()?;
        let result = operation(&tx)?;
        tx.commit()?;
        Ok(result)
    } else {
        operation(conn)
    }
}

pub fn begin_write_transaction(conn: &mut Connection) -> DbResult<()> {
    if !conn.is_autocommit() {
        return Err(DbError::TransactionState(String::from(
            "Cannot begin write transaction: transaction already active",
        )));
    }

    conn.execute_batch("BEGIN IMMEDIATE;")?;
    Ok(())
}

pub fn commit_write_transaction(conn: &mut Connection) -> DbResult<()> {
    if conn.is_autocommit() {
        return Err(DbError::TransactionState(String::from(
            "Cannot commit write transaction: no active transaction",
        )));
    }

    conn.execute_batch("COMMIT;")?;
    Ok(())
}

pub fn rollback_write_transaction(conn: &mut Connection) -> DbResult<()> {
    if conn.is_autocommit() {
        return Err(DbError::TransactionState(String::from(
            "Cannot rollback write transaction: no active transaction",
        )));
    }

    conn.execute_batch("ROLLBACK;")?;
    Ok(())
}

/// Initialize the database with the required schema
pub fn init_db(db_path: &Path) -> DbResult<Connection> {
    // Ensure parent directory exists
    if let Some(parent) = db_path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    let conn = Connection::open(db_path)?;

    // Enable WAL mode for better concurrent read performance
    conn.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys = ON;",
    )?;

    let current_version: i32 = conn
        .query_row(
            "SELECT value FROM metadata WHERE key = 'schema_version'",
            [],
            |row| row.get(0),
        )
        .optional()
        .unwrap_or(None)
        .and_then(|v: String| v.parse().ok())
        .unwrap_or(0);

    if current_version < SCHEMA_VERSION {
        migrate_schema(&conn, current_version)?;
    }

    ensure_branch_call_edges(&conn)?;

    Ok(conn)
}

fn has_schema_object(conn: &Connection, object_type: &str, name: &str) -> DbResult<bool> {
    let exists = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = ?1 AND name = ?2",
            params![object_type, name],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    Ok(exists)
}

/// Whether the store has the per-branch call-edge target overlay.
pub(crate) fn has_branch_call_edges(conn: &Connection) -> DbResult<bool> {
    has_schema_object(conn, "table", "branch_call_edges")
}

/// Whether the store records which branch edges a legacy write left stale.
pub(crate) fn has_branch_call_edges_stale(conn: &Connection) -> DbResult<bool> {
    has_schema_object(conn, "table", "branch_call_edges_stale")
}

/// Whether the store queues overlay rows that deletes may have orphaned.
pub(crate) fn has_branch_call_edges_pending_gc(conn: &Connection) -> DbResult<bool> {
    has_schema_object(conn, "table", "branch_call_edges_pending_gc")
}

fn branch_call_edges_marker_is_current(conn: &Connection) -> DbResult<bool> {
    let marker: Option<String> = conn
        .query_row(
            "SELECT value FROM metadata WHERE key = ?1",
            params![BRANCH_CALL_EDGES_MARKER_KEY],
            |row| row.get(0),
        )
        .optional()?;
    Ok(marker.as_deref() == Some(BRANCH_CALL_EDGES_MARKER_VERSION)
        && has_branch_call_edges(conn)?
        && has_branch_call_edges_stale(conn)?
        && has_schema_object(conn, "trigger", "branch_call_edges_legacy_write")?
        && has_branch_call_edges_pending_gc(conn)?
        && has_schema_object(conn, "trigger", "branch_call_edges_edge_deleted")?
        && member_deleted_trigger_is_current(conn)?)
}

fn member_deleted_trigger_is_current(conn: &Connection) -> DbResult<bool> {
    let sql: Option<String> = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'branch_call_edges_member_deleted'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    Ok(sql.as_deref() == Some(BRANCH_CALL_EDGES_MEMBER_DELETED_TRIGGER_SQL))
}

/// Create the `branch_call_edges` overlay in one immediate transaction.
///
/// The overlay holds each branch's resolved target for a shared `call_edges`
/// row. It starts empty: reads fall back to the legacy shared target only when
/// that target is a member of the branch, so no existing rows are rewritten and
/// the upgrade cost does not depend on store size. Re-running is a no-op.
///
/// Writers without the overlay (0.34.0) rewrite shared targets with
/// `INSERT OR REPLACE`. The `branch_call_edges_legacy_write` trigger runs
/// before such an insert while the old row still exists. It pins every member
/// branch that has no overlay row to the old target when the write changes it,
/// then marks the edge stale for every branch whose overlay differs from the
/// written target, because the writing branch is unknown. The stale check reads
/// the overlay by edge id alone, so it also fires when 0.34.0 deletes an edge
/// whose caller no branch held and later inserts it again. Its inserts
/// carry no conflict clause and skip existing rows with `NOT EXISTS`: SQLite
/// applies the outer statement's `OR REPLACE` to trigger statements, which
/// would otherwise overwrite existing overlays. Branch writers update existing
/// rows instead of inserting, so the trigger never fires for them.
///
/// An overlay row becomes unreachable when its edge is deleted or its caller
/// leaves its branch. Writers without the overlay do both and leave the row.
/// The `branch_call_edges_edge_deleted` and `branch_call_edges_member_deleted`
/// triggers queue such rows' keys in `branch_call_edges_pending_gc`, and the
/// orphan GCs delete the queued rows that are still unreachable then, so the
/// edge or membership a writer restores before that keeps its rows. Writers
/// that drop overlay rows first queue nothing. `INSERT OR REPLACE` deletes
/// fire neither trigger while `recursive_triggers` is off; the insert trigger
/// above covers them.
///
/// The marker also counts as current only while the store holds this release's
/// `branch_call_edges_member_deleted`; a store with an earlier definition has
/// its triggers replaced here, which rewrites no rows.
///
/// A store without `call_edges` or `branch_symbols` has no edges to scope, so
/// it is left without the overlay and reads use the legacy path.
fn ensure_branch_call_edges(conn: &Connection) -> DbResult<()> {
    if branch_call_edges_marker_is_current(conn)?
        || !has_schema_object(conn, "table", "call_edges")?
        || !has_schema_object(conn, "table", "branch_symbols")?
    {
        return Ok(());
    }
    if !conn.is_autocommit() {
        return Err(DbError::TransactionState(String::from(
            "Cannot create branch_call_edges: transaction already active",
        )));
    }

    conn.execute_batch("BEGIN IMMEDIATE;")?;
    let result = (|| -> DbResult<()> {
        if branch_call_edges_marker_is_current(conn)? {
            return Ok(());
        }
        let creates_queue = !has_branch_call_edges_pending_gc(conn)?;
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS branch_call_edges (
                branch TEXT NOT NULL,
                edge_id TEXT NOT NULL,
                to_symbol_id TEXT,
                is_resolved INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (branch, edge_id)
            );
            CREATE INDEX IF NOT EXISTS idx_branch_call_edges_edge ON branch_call_edges(edge_id);
            CREATE INDEX IF NOT EXISTS idx_branch_call_edges_target ON branch_call_edges(branch, to_symbol_id);
            CREATE TABLE IF NOT EXISTS branch_call_edges_stale (
                branch TEXT NOT NULL,
                edge_id TEXT NOT NULL,
                PRIMARY KEY (branch, edge_id)
            );
            CREATE INDEX IF NOT EXISTS idx_branch_call_edges_stale_edge ON branch_call_edges_stale(edge_id);
            DROP TRIGGER IF EXISTS branch_call_edges_legacy_write;
            CREATE TRIGGER branch_call_edges_legacy_write
            BEFORE INSERT ON call_edges
            WHEN EXISTS (
                SELECT 1 FROM call_edges
                WHERE id = NEW.id
                  AND (to_symbol_id IS NOT NEW.to_symbol_id OR is_resolved IS NOT NEW.is_resolved)
            ) OR EXISTS (
                SELECT 1 FROM branch_call_edges bce
                WHERE bce.edge_id = NEW.id
                  AND (bce.to_symbol_id IS NOT NEW.to_symbol_id OR bce.is_resolved IS NOT NEW.is_resolved)
            )
            BEGIN
                INSERT INTO branch_call_edges (branch, edge_id, to_symbol_id, is_resolved)
                SELECT bs.branch, ce.id, ce.to_symbol_id, ce.is_resolved
                FROM call_edges ce
                JOIN branch_symbols bs ON bs.symbol_id = ce.from_symbol_id
                WHERE ce.id = NEW.id
                  AND (ce.to_symbol_id IS NOT NEW.to_symbol_id OR ce.is_resolved IS NOT NEW.is_resolved)
                  AND NOT EXISTS (
                      SELECT 1 FROM branch_call_edges existing
                      WHERE existing.branch = bs.branch AND existing.edge_id = ce.id
                  );
                INSERT INTO branch_call_edges_stale (branch, edge_id)
                SELECT bce.branch, bce.edge_id
                FROM branch_call_edges bce
                WHERE bce.edge_id = NEW.id
                  AND (bce.to_symbol_id IS NOT NEW.to_symbol_id OR bce.is_resolved IS NOT NEW.is_resolved)
                  AND NOT EXISTS (
                      SELECT 1 FROM branch_call_edges_stale existing
                      WHERE existing.branch = bce.branch AND existing.edge_id = bce.edge_id
                  );
            END;
            CREATE TABLE IF NOT EXISTS branch_call_edges_pending_gc (
                branch TEXT NOT NULL,
                edge_id TEXT NOT NULL,
                PRIMARY KEY (branch, edge_id)
            );
            DROP TRIGGER IF EXISTS branch_call_edges_edge_deleted;
            CREATE TRIGGER branch_call_edges_edge_deleted
            AFTER DELETE ON call_edges
            BEGIN
                INSERT OR IGNORE INTO branch_call_edges_pending_gc (branch, edge_id)
                SELECT branch, edge_id FROM branch_call_edges WHERE edge_id = OLD.id;
                INSERT OR IGNORE INTO branch_call_edges_pending_gc (branch, edge_id)
                SELECT branch, edge_id FROM branch_call_edges_stale WHERE edge_id = OLD.id;
            END;
            DROP TRIGGER IF EXISTS branch_call_edges_member_deleted;
            "#,
        )?;
        conn.execute_batch(BRANCH_CALL_EDGES_MEMBER_DELETED_TRIGGER_SQL)?;
        let has_overlay_rows = || -> DbResult<bool> {
            Ok(conn
                .query_row(
                    "SELECT EXISTS (SELECT 1 FROM branch_call_edges) OR EXISTS (SELECT 1 FROM branch_call_edges_stale)",
                    [],
                    |row| row.get::<_, bool>(0),
                )?)
        };
        if creates_queue && has_overlay_rows()? {
            // Rows that earlier writers orphaned were never queued. The first
            // drain sweeps every branch once, as refresh used to, so opening
            // the store deletes nothing: a prune plans and checks liveness
            // before its own drain runs.
            conn.execute(
                "INSERT OR REPLACE INTO metadata (key, value) VALUES (?1, '1')",
                params![BRANCH_CALL_EDGES_SWEEP_PENDING_KEY],
            )?;
        }
        conn.execute(
            "INSERT OR REPLACE INTO metadata (key, value) VALUES (?1, ?2)",
            params![
                BRANCH_CALL_EDGES_MARKER_KEY,
                BRANCH_CALL_EDGES_MARKER_VERSION
            ],
        )?;
        Ok(())
    })();

    match result {
        Ok(()) => {
            conn.execute_batch("COMMIT;")?;
            Ok(())
        }
        Err(error) => {
            conn.execute_batch("ROLLBACK;")?;
            Err(error)
        }
    }
}

/// Opens a published database without creating files or running migrations.
pub fn open_db_read_only(db_path: &Path) -> DbResult<Connection> {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;

    conn.execute_batch("PRAGMA query_only = ON; PRAGMA foreign_keys = ON;")?;

    let stored_version: String = conn
        .query_row(
            "SELECT value FROM metadata WHERE key = 'schema_version'",
            [],
            |row| row.get(0),
        )
        .map_err(|error| {
            DbError::ReadOnlySchema(format!(
                "cannot read schema version (expected {SCHEMA_VERSION}): {error}"
            ))
        })?;
    let current_version = stored_version.parse::<i32>().map_err(|error| {
        DbError::ReadOnlySchema(format!(
            "invalid schema version {stored_version:?} (expected {SCHEMA_VERSION}): {error}"
        ))
    })?;

    if current_version != 6 && current_version != 7 && current_version != SCHEMA_VERSION {
        return Err(DbError::ReadOnlySchema(format!(
            "found version {current_version}, expected {SCHEMA_VERSION}; a writer must migrate the index"
        )));
    }

    Ok(conn)
}

/// Creates an empty in-memory catalog, then locks it for read-only access.
pub fn create_empty_read_only_db() -> DbResult<Connection> {
    let conn = Connection::open_in_memory()?;
    migrate_schema(&conn, 0)?;
    ensure_branch_call_edges(&conn)?;
    conn.execute_batch("PRAGMA query_only = ON; PRAGMA foreign_keys = ON;")?;
    Ok(conn)
}

/// Run schema migrations
fn migrate_schema(conn: &Connection, from_version: i32) -> DbResult<()> {
    if from_version < 1 {
        // Initial schema
        conn.execute_batch(
            r#"
            -- Metadata table (must be created first for schema_version)
            CREATE TABLE IF NOT EXISTS metadata (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            -- Embeddings stored by content hash (deduplicated across branches)
            CREATE TABLE IF NOT EXISTS embeddings (
                content_hash TEXT PRIMARY KEY,
                embedding BLOB NOT NULL,
                chunk_text TEXT NOT NULL,
                model TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );

            -- Chunks table: stores chunk metadata
            CREATE TABLE IF NOT EXISTS chunks (
                chunk_id TEXT PRIMARY KEY,
                content_hash TEXT NOT NULL,
                file_path TEXT NOT NULL,
                start_line INTEGER NOT NULL,
                end_line INTEGER NOT NULL,
                node_type TEXT,
                name TEXT,
                language TEXT NOT NULL,
                blame_sha TEXT,
                blame_author TEXT,
                blame_author_email TEXT,
                blame_committed_at INTEGER,
                blame_summary TEXT,
                document_kind TEXT,
                page_start INTEGER,
                page_end INTEGER,
                source_text TEXT
            );

            -- Branch catalog: which chunks exist on which branch
            CREATE TABLE IF NOT EXISTS branch_chunks (
                branch TEXT NOT NULL,
                chunk_id TEXT NOT NULL,
                PRIMARY KEY (branch, chunk_id)
            );

            -- Indexes for fast lookups
            CREATE INDEX IF NOT EXISTS idx_chunks_content_hash ON chunks(content_hash);
            CREATE INDEX IF NOT EXISTS idx_chunks_file_path ON chunks(file_path);
            CREATE INDEX IF NOT EXISTS idx_chunks_name ON chunks(name);
            CREATE INDEX IF NOT EXISTS idx_chunks_name_lower ON chunks(lower(name));
            CREATE INDEX IF NOT EXISTS idx_branch_chunks_branch ON branch_chunks(branch);
            CREATE INDEX IF NOT EXISTS idx_branch_chunks_chunk_id ON branch_chunks(chunk_id);
            "#,
        )?;

        // Set schema version
        conn.execute(
            "INSERT OR REPLACE INTO metadata (key, value) VALUES ('schema_version', ?)",
            params!["1"],
        )?;
    }

    if from_version < 2 {
        // v2: Call graph tables
        conn.execute_batch(
            r#"
            -- Symbols table: function/class/method definitions extracted from source files
            CREATE TABLE IF NOT EXISTS symbols (
                id TEXT PRIMARY KEY,
                file_path TEXT NOT NULL,
                name TEXT NOT NULL,
                kind TEXT NOT NULL,
                start_line INTEGER NOT NULL,
                start_col INTEGER NOT NULL,
                end_line INTEGER NOT NULL,
                end_col INTEGER NOT NULL,
                language TEXT NOT NULL
            );

            -- Call edges: relationships between symbols (caller -> callee)
            CREATE TABLE IF NOT EXISTS call_edges (
                id TEXT PRIMARY KEY,
                from_symbol_id TEXT NOT NULL,
                target_name TEXT NOT NULL,
                to_symbol_id TEXT,
                call_type TEXT NOT NULL,
                confidence TEXT NOT NULL DEFAULT 'Direct',
                line INTEGER NOT NULL,
                col INTEGER NOT NULL,
                is_resolved INTEGER NOT NULL DEFAULT 0,
                FOREIGN KEY (from_symbol_id) REFERENCES symbols(id) ON DELETE CASCADE
            );

            -- Branch-symbol catalog: which symbols exist on which branch
            CREATE TABLE IF NOT EXISTS branch_symbols (
                branch TEXT NOT NULL,
                symbol_id TEXT NOT NULL,
                PRIMARY KEY (branch, symbol_id)
            );

            -- Indexes
            CREATE INDEX IF NOT EXISTS idx_symbols_file_path ON symbols(file_path);
            CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
            CREATE INDEX IF NOT EXISTS idx_call_edges_from ON call_edges(from_symbol_id);
            CREATE INDEX IF NOT EXISTS idx_call_edges_to ON call_edges(to_symbol_id);
            CREATE INDEX IF NOT EXISTS idx_call_edges_target_name ON call_edges(target_name);
            CREATE INDEX IF NOT EXISTS idx_branch_symbols_branch ON branch_symbols(branch);
            CREATE INDEX IF NOT EXISTS idx_branch_symbols_symbol_id ON branch_symbols(symbol_id);
            "#,
        )?;

        // Update schema version
        conn.execute(
            "INSERT OR REPLACE INTO metadata (key, value) VALUES ('schema_version', ?)",
            params!["2"],
        )?;
    }
    if from_version < 3 {
        conn.execute_batch(
            r#"
            PRAGMA foreign_keys = OFF;

            BEGIN;

            CREATE TABLE call_edges_new (
                id TEXT PRIMARY KEY,
                from_symbol_id TEXT NOT NULL,
                target_name TEXT NOT NULL,
                to_symbol_id TEXT,
                call_type TEXT NOT NULL,
                confidence TEXT NOT NULL DEFAULT 'Direct',
                line INTEGER NOT NULL,
                col INTEGER NOT NULL,
                is_resolved INTEGER NOT NULL DEFAULT 0,
                FOREIGN KEY (from_symbol_id) REFERENCES symbols(id) ON DELETE CASCADE
            );

            INSERT INTO call_edges_new (id, from_symbol_id, target_name, to_symbol_id, call_type, confidence, line, col, is_resolved)
            SELECT id, from_symbol_id, target_name, to_symbol_id, call_type, 'Direct', line, col, is_resolved
            FROM call_edges;

            DROP TABLE call_edges;
            ALTER TABLE call_edges_new RENAME TO call_edges;

            CREATE INDEX IF NOT EXISTS idx_call_edges_from ON call_edges(from_symbol_id);
            CREATE INDEX IF NOT EXISTS idx_call_edges_to ON call_edges(to_symbol_id);
            CREATE INDEX IF NOT EXISTS idx_call_edges_target_name ON call_edges(target_name);

            COMMIT;

            PRAGMA foreign_keys = ON;
            "#,
        )?;

        conn.execute(
            "INSERT OR REPLACE INTO metadata (key, value) VALUES ('schema_version', ?)",
            params!["3"],
        )?;
    }

    if from_version < 4 {
        conn.execute_batch(
            r#"
            CREATE INDEX IF NOT EXISTS idx_chunks_name ON chunks(name);
            CREATE INDEX IF NOT EXISTS idx_chunks_name_lower ON chunks(lower(name));
            "#,
        )?;

        conn.execute(
            "INSERT OR REPLACE INTO metadata (key, value) VALUES ('schema_version', ?)",
            params!["4"],
        )?;
    }

    // v5: Add confidence column. Only needed for databases that already went
    // through the v3 migration with old code (which didn't include confidence).
    // Fresh installs and upgrades from v2 or below already have the column
    // from the modified v2/v3 CREATE TABLE statements above.
    if (3..5).contains(&from_version) {
        conn.execute_batch(
            r#"
            ALTER TABLE call_edges ADD COLUMN confidence TEXT NOT NULL DEFAULT 'Direct';
            "#,
        )?;

        conn.execute(
            "INSERT OR REPLACE INTO metadata (key, value) VALUES ('schema_version', ?)",
            params!["5"],
        )?;
    }

    if (1..6).contains(&from_version) {
        conn.execute_batch(
            r#"
            ALTER TABLE chunks ADD COLUMN blame_sha TEXT;
            ALTER TABLE chunks ADD COLUMN blame_author TEXT;
            ALTER TABLE chunks ADD COLUMN blame_author_email TEXT;
            ALTER TABLE chunks ADD COLUMN blame_committed_at INTEGER;
            ALTER TABLE chunks ADD COLUMN blame_summary TEXT;
            "#,
        )?;

        conn.execute(
            "INSERT OR REPLACE INTO metadata (key, value) VALUES ('schema_version', ?)",
            params!["6"],
        )?;
    }

    if from_version == 6 {
        // v7 is the schema gate for project-relative catalog paths. The writer
        // owns the cross-artifact rebuild, so this step only advances the marker.
        conn.execute(
            "INSERT OR REPLACE INTO metadata (key, value) VALUES ('schema_version', '7')",
            [],
        )?;
    }

    if (1..8).contains(&from_version) {
        // v8: Persist document metadata and extracted source text. Existing code
        // chunks remain NULL in all four columns. Keep the DDL and version marker
        // atomic so an interrupted or failed upgrade can be retried safely.
        let migration = conn.unchecked_transaction()?;
        let existing_columns: HashSet<String> = {
            let mut stmt = migration.prepare("PRAGMA table_info(chunks)")?;
            let rows = stmt.query_map([], |row| row.get(1))?;
            rows.collect::<Result<_, _>>()?
        };
        for (column, data_type) in [
            ("document_kind", "TEXT"),
            ("page_start", "INTEGER"),
            ("page_end", "INTEGER"),
            ("source_text", "TEXT"),
        ] {
            if !existing_columns.contains(column) {
                migration.execute_batch(&format!(
                    "ALTER TABLE chunks ADD COLUMN {column} {data_type};"
                ))?;
            }
        }

        migration.execute(
            "INSERT OR REPLACE INTO metadata (key, value) VALUES ('schema_version', ?)",
            params![SCHEMA_VERSION.to_string()],
        )?;
        migration.commit()?;
    }

    if from_version == 0 {
        conn.execute(
            "INSERT OR REPLACE INTO metadata (key, value) VALUES ('schema_version', ?)",
            params![SCHEMA_VERSION.to_string()],
        )?;
    }

    Ok(())
}

// ============================================================================
// Embedding Operations
// ============================================================================

/// Check if an embedding exists for a content hash
pub fn embedding_exists(conn: &Connection, content_hash: &str) -> DbResult<bool> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM embeddings WHERE content_hash = ?",
        params![content_hash],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

/// Get embedding for a content hash
pub fn get_embedding(conn: &Connection, content_hash: &str) -> DbResult<Option<Vec<u8>>> {
    let result = conn
        .query_row(
            "SELECT embedding FROM embeddings WHERE content_hash = ?",
            params![content_hash],
            |row| row.get(0),
        )
        .optional()?;
    Ok(result)
}

/// Insert or update an embedding
pub fn upsert_embedding(
    conn: &Connection,
    content_hash: &str,
    embedding: &[u8],
    chunk_text: &str,
    model: &str,
) -> DbResult<()> {
    conn.execute(
        r#"
        INSERT INTO embeddings (content_hash, embedding, chunk_text, model, created_at)
        VALUES (?, ?, ?, ?, strftime('%s', 'now'))
        ON CONFLICT(content_hash) DO UPDATE SET
            embedding = excluded.embedding,
            model = excluded.model
        "#,
        params![content_hash, embedding, chunk_text, model],
    )?;
    Ok(())
}

/// Batch insert or update embeddings within a single transaction
pub fn upsert_embeddings_batch(
    conn: &mut Connection,
    embeddings: &[(String, Vec<u8>, String, String)],
) -> DbResult<()> {
    if embeddings.is_empty() {
        return Ok(());
    }

    run_batch_with_write_transaction(conn, |conn| {
        let mut stmt = conn.prepare(
            r#"
            INSERT INTO embeddings (content_hash, embedding, chunk_text, model, created_at)
            VALUES (?, ?, ?, ?, strftime('%s', 'now'))
            ON CONFLICT(content_hash) DO UPDATE SET
                embedding = excluded.embedding,
                model = excluded.model
            "#,
        )?;

        for (content_hash, embedding, chunk_text, model) in embeddings {
            stmt.execute(params![content_hash, embedding, chunk_text, model])?;
        }
        Ok(())
    })
}

/// Get multiple embeddings by content hashes
#[allow(dead_code)]
pub fn get_embeddings_batch(
    conn: &Connection,
    content_hashes: &[String],
) -> DbResult<Vec<(String, Vec<u8>)>> {
    if content_hashes.is_empty() {
        return Ok(vec![]);
    }
    let mut results = Vec::new();
    for chunk in content_hashes.chunks(SQL_BIND_PARAM_BATCH_SIZE) {
        let placeholders: String = chunk.iter().map(|_| "?").collect::<Vec<_>>().join(",");
        let query = format!(
            "SELECT content_hash, embedding FROM embeddings WHERE content_hash IN ({})",
            placeholders
        );

        let mut stmt = conn.prepare(&query)?;
        let params: Vec<&dyn rusqlite::ToSql> =
            chunk.iter().map(|s| s as &dyn rusqlite::ToSql).collect();

        let rows = stmt.query_map(params.as_slice(), |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Vec<u8>>(1)?))
        })?;

        for row in rows {
            results.push(row?);
        }
    }
    Ok(results)
}

/// Get content hashes that don't have embeddings yet
pub fn get_missing_embeddings(
    conn: &Connection,
    content_hashes: &[String],
) -> DbResult<Vec<String>> {
    if content_hashes.is_empty() {
        return Ok(vec![]);
    }
    let mut existing = std::collections::HashSet::new();
    for chunk in content_hashes.chunks(SQL_BIND_PARAM_BATCH_SIZE) {
        let placeholders: String = chunk.iter().map(|_| "?").collect::<Vec<_>>().join(",");
        let query = format!(
            "SELECT content_hash FROM embeddings WHERE content_hash IN ({})",
            placeholders
        );

        let mut stmt = conn.prepare(&query)?;
        let params: Vec<&dyn rusqlite::ToSql> =
            chunk.iter().map(|s| s as &dyn rusqlite::ToSql).collect();

        let batch_existing: std::collections::HashSet<String> = stmt
            .query_map(params.as_slice(), |row| row.get::<_, String>(0))?
            .filter_map(|r| r.ok())
            .collect();

        existing.extend(batch_existing);
    }

    Ok(content_hashes
        .iter()
        .filter(|h| !existing.contains(*h))
        .cloned()
        .collect())
}

// ============================================================================
// Chunk Operations
// ============================================================================

const CHUNK_SELECT_COLUMNS: &str = "chunk_id, content_hash, file_path, start_line, end_line, node_type, name, language, blame_sha, blame_author, blame_author_email, blame_committed_at, blame_summary, document_kind, page_start, page_end, source_text";
const LEGACY_CHUNK_SELECT_COLUMNS: &str = "chunk_id, content_hash, file_path, start_line, end_line, node_type, name, language, blame_sha, blame_author, blame_author_email, blame_committed_at, blame_summary, NULL AS document_kind, NULL AS page_start, NULL AS page_end, NULL AS source_text";

fn prepare_chunk_query<'conn>(conn: &'conn Connection, tail: &str) -> DbResult<Statement<'conn>> {
    let query = format!("SELECT {CHUNK_SELECT_COLUMNS} {tail}");
    match conn.prepare(&query) {
        Ok(statement) => Ok(statement),
        Err(error) => {
            if !error.to_string().contains("no such column: document_kind") {
                return Err(error.into());
            }

            let version = get_metadata(conn, "schema_version")?;
            if !matches!(version.as_deref(), Some("6" | "7")) {
                return Err(error.into());
            }

            let legacy_query = format!("SELECT {LEGACY_CHUNK_SELECT_COLUMNS} {tail}");
            Ok(conn.prepare(&legacy_query)?)
        }
    }
}

/// Insert or update a chunk
#[allow(clippy::too_many_arguments)]
pub fn upsert_chunk_with_blame(
    conn: &Connection,
    chunk_id: &str,
    content_hash: &str,
    file_path: &str,
    start_line: u32,
    end_line: u32,
    node_type: Option<&str>,
    name: Option<&str>,
    language: &str,
    blame_sha: Option<&str>,
    blame_author: Option<&str>,
    blame_author_email: Option<&str>,
    blame_committed_at: Option<i64>,
    blame_summary: Option<&str>,
    document_kind: Option<&str>,
    page_start: Option<u32>,
    page_end: Option<u32>,
    source_text: Option<&str>,
) -> DbResult<()> {
    conn.execute(
        r#"
        INSERT INTO chunks (chunk_id, content_hash, file_path, start_line, end_line, node_type, name, language, blame_sha, blame_author, blame_author_email, blame_committed_at, blame_summary, document_kind, page_start, page_end, source_text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(chunk_id) DO UPDATE SET
            content_hash = excluded.content_hash,
            file_path = excluded.file_path,
            start_line = excluded.start_line,
            end_line = excluded.end_line,
            node_type = excluded.node_type,
            name = excluded.name,
            language = excluded.language,
            blame_sha = excluded.blame_sha,
            blame_author = excluded.blame_author,
            blame_author_email = excluded.blame_author_email,
            blame_committed_at = excluded.blame_committed_at,
            blame_summary = excluded.blame_summary,
            document_kind = excluded.document_kind,
            page_start = excluded.page_start,
            page_end = excluded.page_end,
            source_text = excluded.source_text
        "#,
        params![
            chunk_id,
            content_hash,
            file_path,
            start_line,
            end_line,
            node_type,
            name,
            language,
            blame_sha,
            blame_author,
            blame_author_email,
            blame_committed_at,
            blame_summary,
            document_kind,
            page_start,
            page_end,
            source_text
        ],
    )?;
    Ok(())
}

/// Batch insert or update chunks within a single transaction
pub fn upsert_chunks_batch(conn: &mut Connection, chunks: &[ChunkRow]) -> DbResult<()> {
    if chunks.is_empty() {
        return Ok(());
    }

    run_batch_with_write_transaction(conn, |conn| {
        let mut stmt = conn.prepare(
            r#"
            INSERT INTO chunks (chunk_id, content_hash, file_path, start_line, end_line, node_type, name, language, blame_sha, blame_author, blame_author_email, blame_committed_at, blame_summary, document_kind, page_start, page_end, source_text)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(chunk_id) DO UPDATE SET
                content_hash = excluded.content_hash,
                file_path = excluded.file_path,
                start_line = excluded.start_line,
                end_line = excluded.end_line,
                node_type = excluded.node_type,
                name = excluded.name,
                language = excluded.language,
                blame_sha = excluded.blame_sha,
                blame_author = excluded.blame_author,
                blame_author_email = excluded.blame_author_email,
                blame_committed_at = excluded.blame_committed_at,
                blame_summary = excluded.blame_summary,
                document_kind = excluded.document_kind,
                page_start = excluded.page_start,
                page_end = excluded.page_end,
                source_text = excluded.source_text
            "#,
        )?;

        for chunk in chunks {
            stmt.execute(params![
                chunk.chunk_id,
                chunk.content_hash,
                chunk.file_path,
                chunk.start_line,
                chunk.end_line,
                chunk.node_type,
                chunk.name,
                chunk.language,
                chunk.blame_sha,
                chunk.blame_author,
                chunk.blame_author_email,
                chunk.blame_committed_at,
                chunk.blame_summary,
                chunk.document_kind,
                chunk.page_start,
                chunk.page_end,
                chunk.source_text
            ])?;
        }

        Ok(())
    })
}

/// Get chunk by ID
pub fn get_chunk(conn: &Connection, chunk_id: &str) -> DbResult<Option<ChunkRow>> {
    let mut stmt = prepare_chunk_query(conn, "FROM chunks WHERE chunk_id = ?")?;
    let result = stmt
        .query_row(params![chunk_id], |row| {
            Ok(ChunkRow {
                chunk_id: row.get(0)?,
                content_hash: row.get(1)?,
                file_path: row.get(2)?,
                start_line: row.get(3)?,
                end_line: row.get(4)?,
                node_type: row.get(5)?,
                name: row.get(6)?,
                language: row.get(7)?,
                blame_sha: row.get(8)?,
                blame_author: row.get(9)?,
                blame_author_email: row.get(10)?,
                blame_committed_at: row.get(11)?,
                blame_summary: row.get(12)?,
                document_kind: row.get(13)?,
                page_start: row.get(14)?,
                page_end: row.get(15)?,
                source_text: row.get(16)?,
            })
        })
        .optional()?;
    Ok(result)
}

/// Get all chunks for a file
pub fn get_chunks_by_file(conn: &Connection, file_path: &str) -> DbResult<Vec<ChunkRow>> {
    let mut stmt = prepare_chunk_query(
        conn,
        "FROM chunks WHERE file_path = ? ORDER BY page_start IS NULL, page_start, start_line, chunk_id",
    )?;

    let rows = stmt.query_map(params![file_path], |row| {
        Ok(ChunkRow {
            chunk_id: row.get(0)?,
            content_hash: row.get(1)?,
            file_path: row.get(2)?,
            start_line: row.get(3)?,
            end_line: row.get(4)?,
            node_type: row.get(5)?,
            name: row.get(6)?,
            language: row.get(7)?,
            blame_sha: row.get(8)?,
            blame_author: row.get(9)?,
            blame_author_email: row.get(10)?,
            blame_committed_at: row.get(11)?,
            blame_summary: row.get(12)?,
            document_kind: row.get(13)?,
            page_start: row.get(14)?,
            page_end: row.get(15)?,
            source_text: row.get(16)?,
        })
    })?;

    let mut results = Vec::new();
    for row in rows {
        results.push(row?);
    }
    Ok(results)
}

pub fn get_chunks_by_name(conn: &Connection, name: &str) -> DbResult<Vec<ChunkRow>> {
    let mut stmt = prepare_chunk_query(conn, "FROM chunks WHERE name = ?")?;

    let rows = stmt.query_map(params![name], |row| {
        Ok(ChunkRow {
            chunk_id: row.get(0)?,
            content_hash: row.get(1)?,
            file_path: row.get(2)?,
            start_line: row.get(3)?,
            end_line: row.get(4)?,
            node_type: row.get(5)?,
            name: row.get(6)?,
            language: row.get(7)?,
            blame_sha: row.get(8)?,
            blame_author: row.get(9)?,
            blame_author_email: row.get(10)?,
            blame_committed_at: row.get(11)?,
            blame_summary: row.get(12)?,
            document_kind: row.get(13)?,
            page_start: row.get(14)?,
            page_end: row.get(15)?,
            source_text: row.get(16)?,
        })
    })?;

    let mut results = Vec::new();
    for row in rows {
        results.push(row?);
    }
    Ok(results)
}

pub fn get_chunks_by_name_ci(conn: &Connection, name: &str) -> DbResult<Vec<ChunkRow>> {
    let mut stmt = prepare_chunk_query(conn, "FROM chunks WHERE lower(name) = lower(?)")?;

    let rows = stmt.query_map(params![name], |row| {
        Ok(ChunkRow {
            chunk_id: row.get(0)?,
            content_hash: row.get(1)?,
            file_path: row.get(2)?,
            start_line: row.get(3)?,
            end_line: row.get(4)?,
            node_type: row.get(5)?,
            name: row.get(6)?,
            language: row.get(7)?,
            blame_sha: row.get(8)?,
            blame_author: row.get(9)?,
            blame_author_email: row.get(10)?,
            blame_committed_at: row.get(11)?,
            blame_summary: row.get(12)?,
            document_kind: row.get(13)?,
            page_start: row.get(14)?,
            page_end: row.get(15)?,
            source_text: row.get(16)?,
        })
    })?;

    let mut results = Vec::new();
    for row in rows {
        results.push(row?);
    }
    Ok(results)
}

/// Delete chunks for a file
pub fn delete_chunks_by_file(conn: &Connection, file_path: &str) -> DbResult<usize> {
    let count = conn.execute("DELETE FROM chunks WHERE file_path = ?", params![file_path])?;
    Ok(count)
}

/// Delete chunks by their IDs.
pub fn delete_chunks_by_ids(conn: &Connection, chunk_ids: &[String]) -> DbResult<usize> {
    if chunk_ids.is_empty() {
        return Ok(0);
    }

    let mut deleted = 0;
    for chunk_batch in chunk_ids.chunks(SQL_BIND_PARAM_BATCH_SIZE) {
        let placeholders = std::iter::repeat_n("?", chunk_batch.len())
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!("DELETE FROM chunks WHERE chunk_id IN ({})", placeholders);
        deleted += conn.execute(&sql, rusqlite::params_from_iter(chunk_batch.iter()))?;
    }

    Ok(deleted)
}

#[derive(Debug, Clone)]
pub struct ChunkRow {
    pub chunk_id: String,
    pub content_hash: String,
    pub file_path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub node_type: Option<String>,
    pub name: Option<String>,
    pub language: String,
    pub blame_sha: Option<String>,
    pub blame_author: Option<String>,
    pub blame_author_email: Option<String>,
    pub blame_committed_at: Option<i64>,
    pub blame_summary: Option<String>,
    pub document_kind: Option<String>,
    pub page_start: Option<u32>,
    pub page_end: Option<u32>,
    pub source_text: Option<String>,
}

// ============================================================================
// Branch Catalog Operations
// ============================================================================

/// Add chunks to a branch
pub fn add_chunks_to_branch(conn: &Connection, branch: &str, chunk_ids: &[String]) -> DbResult<()> {
    if chunk_ids.is_empty() {
        return Ok(());
    }

    let mut stmt =
        conn.prepare("INSERT OR IGNORE INTO branch_chunks (branch, chunk_id) VALUES (?, ?)")?;

    for chunk_id in chunk_ids {
        stmt.execute(params![branch, chunk_id])?;
    }
    Ok(())
}

/// Batch add chunks to a branch within a single transaction
pub fn add_chunks_to_branch_batch(
    conn: &mut Connection,
    branch: &str,
    chunk_ids: &[String],
) -> DbResult<()> {
    if chunk_ids.is_empty() {
        return Ok(());
    }

    run_batch_with_write_transaction(conn, |conn| {
        let mut stmt =
            conn.prepare("INSERT OR IGNORE INTO branch_chunks (branch, chunk_id) VALUES (?, ?)")?;

        for chunk_id in chunk_ids {
            stmt.execute(params![branch, chunk_id])?;
        }

        Ok(())
    })
}

/// Copy one branch's chunk and symbol membership into another branch.
/// Returns (copied chunk rows, copied symbol rows).
pub fn copy_branch_catalog(
    conn: &mut Connection,
    from_branch: &str,
    to_branch: &str,
) -> DbResult<(usize, usize)> {
    if from_branch == to_branch {
        return Ok((0, 0));
    }

    run_batch_with_write_transaction(conn, |conn| {
        let chunks = conn.execute(
            "INSERT OR IGNORE INTO branch_chunks (branch, chunk_id) \
             SELECT ?2, chunk_id FROM branch_chunks WHERE branch = ?1",
            params![from_branch, to_branch],
        )?;
        let symbols = conn.execute(
            "INSERT OR IGNORE INTO branch_symbols (branch, symbol_id) \
             SELECT ?2, symbol_id FROM branch_symbols WHERE branch = ?1",
            params![from_branch, to_branch],
        )?;
        copy_branch_call_edge_targets(conn, from_branch, to_branch)?;
        Ok((chunks, symbols))
    })
}

/// Remove all chunks from a branch (for re-indexing)
pub fn clear_branch(conn: &Connection, branch: &str) -> DbResult<usize> {
    let count = conn.execute(
        "DELETE FROM branch_chunks WHERE branch = ?",
        params![branch],
    )?;
    Ok(count)
}

/// Return chunk IDs that are still referenced by any branch.
pub fn get_referenced_chunk_ids(conn: &Connection, chunk_ids: &[String]) -> DbResult<Vec<String>> {
    if chunk_ids.is_empty() {
        return Ok(Vec::new());
    }

    let mut results = Vec::new();
    for chunk in chunk_ids.chunks(SQL_BIND_PARAM_BATCH_SIZE) {
        let placeholders = std::iter::repeat_n("?", chunk.len())
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "SELECT DISTINCT chunk_id FROM branch_chunks WHERE chunk_id IN ({})",
            placeholders
        );
        let params = rusqlite::params_from_iter(chunk.iter());
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params, |row| row.get::<_, String>(0))?;
        for row in rows {
            results.push(row?);
        }
    }

    Ok(results)
}

/// Remove branch catalog entries for specific chunk IDs.
pub fn delete_branch_chunks_by_chunk_ids(
    conn: &Connection,
    chunk_ids: &[String],
) -> DbResult<usize> {
    if chunk_ids.is_empty() {
        return Ok(0);
    }

    let mut total = 0;
    for chunk in chunk_ids.chunks(SQL_BIND_PARAM_BATCH_SIZE) {
        let placeholders = std::iter::repeat_n("?", chunk.len())
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "DELETE FROM branch_chunks WHERE chunk_id IN ({})",
            placeholders
        );
        let params = rusqlite::params_from_iter(chunk.iter());
        total += conn.execute(&sql, params)?;
    }

    Ok(total)
}

/// Remove branch catalog entries for specific chunk IDs on a specific branch.
pub fn delete_branch_chunks_for_branch(
    conn: &Connection,
    branch: &str,
    chunk_ids: &[String],
) -> DbResult<usize> {
    if chunk_ids.is_empty() {
        return Ok(0);
    }

    let mut total = 0;
    for chunk in chunk_ids.chunks(SQL_BIND_PARAM_BATCH_SIZE) {
        let placeholders = std::iter::repeat_n("?", chunk.len())
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "DELETE FROM branch_chunks WHERE branch = ? AND chunk_id IN ({})",
            placeholders
        );
        let params = rusqlite::params_from_iter(
            std::iter::once(branch).chain(chunk.iter().map(|s| s.as_str())),
        );
        total += conn.execute(&sql, params)?;
    }

    Ok(total)
}

/// Get all chunk IDs for a branch
pub fn get_branch_chunk_ids(conn: &Connection, branch: &str) -> DbResult<Vec<String>> {
    let mut stmt = conn.prepare("SELECT chunk_id FROM branch_chunks WHERE branch = ?")?;
    let rows = stmt.query_map(params![branch], |row| row.get::<_, String>(0))?;

    let mut results = Vec::new();
    for row in rows {
        results.push(row?);
    }
    Ok(results)
}

/// Get distinct indexed file paths for a branch from its active chunk catalog.
pub fn get_branch_file_paths(conn: &Connection, branch: &str) -> DbResult<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT c.file_path FROM branch_chunks bc JOIN chunks c ON c.chunk_id = bc.chunk_id WHERE bc.branch = ? ORDER BY c.file_path",
    )?;
    let rows = stmt.query_map(params![branch], |row| row.get::<_, String>(0))?;
    let mut results = Vec::new();
    for row in rows {
        results.push(row?);
    }
    Ok(results)
}

/// Get chunk IDs whose blame commit timestamp is within the inclusive bounds.
/// A temporal filter excludes chunks without blame metadata.
pub fn get_chunk_ids_by_blame_date(
    conn: &Connection,
    since: Option<i64>,
    until: Option<i64>,
) -> DbResult<Vec<String>> {
    let mut stmt = conn.prepare(
        r#"
        SELECT chunk_id FROM chunks
        WHERE blame_committed_at IS NOT NULL
          AND (?1 IS NULL OR blame_committed_at >= ?1)
          AND (?2 IS NULL OR blame_committed_at <= ?2)
        ORDER BY chunk_id
        "#,
    )?;
    let rows = stmt.query_map(params![since, until], |row| row.get::<_, String>(0))?;

    let mut results = Vec::new();
    for row in rows {
        results.push(row?);
    }
    Ok(results)
}

/// Get chunks that exist on branch A but not on branch B (delta)
pub fn get_branch_delta(
    conn: &Connection,
    branch: &str,
    base_branch: &str,
) -> DbResult<BranchDelta> {
    // Chunks added (on branch but not on base)
    let mut added_stmt = conn.prepare(
        r#"
        SELECT bc.chunk_id FROM branch_chunks bc
        WHERE bc.branch = ?
        AND bc.chunk_id NOT IN (
            SELECT chunk_id FROM branch_chunks WHERE branch = ?
        )
        "#,
    )?;
    let added: Vec<String> = added_stmt
        .query_map(params![branch, base_branch], |row| row.get::<_, String>(0))?
        .filter_map(|r| r.ok())
        .collect();

    // Chunks removed (on base but not on branch)
    let mut removed_stmt = conn.prepare(
        r#"
        SELECT bc.chunk_id FROM branch_chunks bc
        WHERE bc.branch = ?
        AND bc.chunk_id NOT IN (
            SELECT chunk_id FROM branch_chunks WHERE branch = ?
        )
        "#,
    )?;
    let removed: Vec<String> = removed_stmt
        .query_map(params![base_branch, branch], |row| row.get::<_, String>(0))?
        .filter_map(|r| r.ok())
        .collect();

    Ok(BranchDelta { added, removed })
}

#[derive(Debug, Clone)]
pub struct BranchDelta {
    pub added: Vec<String>,
    pub removed: Vec<String>,
}

/// Check if a chunk exists on a branch
pub fn chunk_exists_on_branch(conn: &Connection, branch: &str, chunk_id: &str) -> DbResult<bool> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM branch_chunks WHERE branch = ? AND chunk_id = ?",
        params![branch, chunk_id],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

const GET_ALL_BRANCHES_SQL: &str = r#"
        WITH RECURSIVE
        chunk_branches(branch) AS (
            SELECT min(branch) FROM branch_chunks
            UNION ALL
            SELECT (SELECT min(branch) FROM branch_chunks WHERE branch > chunk_branches.branch)
            FROM chunk_branches
            WHERE chunk_branches.branch IS NOT NULL
        ),
        symbol_branches(branch) AS (
            SELECT min(branch) FROM branch_symbols
            UNION ALL
            SELECT (SELECT min(branch) FROM branch_symbols WHERE branch > symbol_branches.branch)
            FROM symbol_branches
            WHERE symbol_branches.branch IS NOT NULL
        )
        SELECT branch FROM chunk_branches WHERE branch IS NOT NULL
        UNION
        SELECT branch FROM symbol_branches WHERE branch IS NOT NULL
        "#;

/// Get all branches.
///
/// Skip-scans the branch-leading primary keys: one index seek per distinct
/// branch instead of reading every catalog row.
pub fn get_all_branches(conn: &Connection) -> DbResult<Vec<String>> {
    let mut stmt = conn.prepare(GET_ALL_BRANCHES_SQL)?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;

    let mut results = Vec::new();
    for row in rows {
        results.push(row?);
    }
    Ok(results)
}

/// Remove all indexed data so a force rebuild starts from an empty database.
pub fn clear_all_indexed_data(conn: &Connection) -> DbResult<()> {
    if has_branch_call_edges(conn)? {
        conn.execute("DELETE FROM branch_call_edges", [])?;
    }
    if has_branch_call_edges_stale(conn)? {
        conn.execute("DELETE FROM branch_call_edges_stale", [])?;
    }
    conn.execute("DELETE FROM branch_symbols", [])?;
    conn.execute("DELETE FROM branch_chunks", [])?;
    conn.execute("DELETE FROM call_edges", [])?;
    conn.execute("DELETE FROM symbols", [])?;
    conn.execute("DELETE FROM chunks", [])?;
    conn.execute("DELETE FROM embeddings", [])?;
    if has_branch_call_edges_pending_gc(conn)? {
        conn.execute("DELETE FROM branch_call_edges_pending_gc", [])?;
    }
    Ok(())
}

// ============================================================================
// Metadata Operations
// ============================================================================

/// Get a metadata value
pub fn get_metadata(conn: &Connection, key: &str) -> DbResult<Option<String>> {
    let result = conn
        .query_row(
            "SELECT value FROM metadata WHERE key = ?",
            params![key],
            |row| row.get(0),
        )
        .optional()?;
    Ok(result)
}

/// Set a metadata value
pub fn set_metadata(conn: &Connection, key: &str, value: &str) -> DbResult<()> {
    conn.execute(
        "INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)",
        params![key, value],
    )?;
    Ok(())
}

/// Delete a metadata value
pub fn delete_metadata(conn: &Connection, key: &str) -> DbResult<bool> {
    let count = conn.execute("DELETE FROM metadata WHERE key = ?", params![key])?;
    Ok(count > 0)
}

// ============================================================================
// Garbage Collection
// ============================================================================

// The orphan GCs below use NOT EXISTS, which probes an index per row, where
// `NOT IN (SELECT ...)` materialized the whole subquery first. They keep NOT
// IN's NULL semantics: a NULL key is deleted only when the referencing table
// is empty, and a NULL in the referenced column deletes nothing. Keys that are
// `TEXT PRIMARY KEY` on rowid tables (embeddings.content_hash, chunks.chunk_id,
// symbols.id) can hold NULL; the other compared columns are NOT NULL.

/// Delete orphaned embeddings (not referenced by any chunk)
pub fn gc_orphan_embeddings(conn: &Connection) -> DbResult<usize> {
    let count = conn.execute(
        r#"
        DELETE FROM embeddings
        WHERE NOT EXISTS (
            SELECT 1 FROM chunks c WHERE c.content_hash = embeddings.content_hash
          )
          AND (embeddings.content_hash IS NOT NULL OR NOT EXISTS (SELECT 1 FROM chunks))
        "#,
        [],
    )?;
    Ok(count)
}

/// Delete orphaned chunks (not referenced by any branch)
pub fn gc_orphan_chunks(conn: &Connection) -> DbResult<usize> {
    let count = conn.execute(
        r#"
        DELETE FROM chunks
        WHERE NOT EXISTS (
            SELECT 1 FROM branch_chunks bc WHERE bc.chunk_id = chunks.chunk_id
          )
          AND (chunks.chunk_id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM branch_chunks))
        "#,
        [],
    )?;
    Ok(count)
}

const CALL_EDGE_CALLER_IN_NO_BRANCH: &str = r#"
    NOT EXISTS (
        SELECT 1 FROM branch_symbols bs WHERE bs.symbol_id = call_edges.from_symbol_id
    )
"#;

const CALL_EDGE_CALLER_NOT_A_SYMBOL: &str = r#"
    NOT EXISTS (SELECT 1 FROM symbols s WHERE s.id = call_edges.from_symbol_id)
    AND NOT EXISTS (SELECT 1 FROM symbols WHERE id IS NULL)
"#;

/// Delete orphaned symbols (not referenced by any branch)
pub fn gc_orphan_symbols(conn: &Connection) -> DbResult<usize> {
    // First, delete call edges referencing orphan symbols to avoid FK violation.
    // The symbol delete's FK cascade then has no edges left to remove.
    delete_call_edges_with_branch_targets(conn, CALL_EDGE_CALLER_IN_NO_BRANCH)?;
    let count = conn.execute(
        r#"
        DELETE FROM symbols
        WHERE NOT EXISTS (
            SELECT 1 FROM branch_symbols bs WHERE bs.symbol_id = symbols.id
          )
          AND (symbols.id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM branch_symbols))
        "#,
        [],
    )?;
    gc_pending_branch_call_edges(conn)?;
    Ok(count)
}

/// Delete orphaned call edges (from_symbol not in symbols table)
pub fn gc_orphan_call_edges(conn: &Connection) -> DbResult<usize> {
    let count = delete_call_edges_with_branch_targets(conn, CALL_EDGE_CALLER_NOT_A_SYMBOL)?;
    gc_pending_branch_call_edges(conn)?;
    Ok(count)
}

/// Delete the call edges matching `predicate` (a condition on `call_edges`),
/// with their branch targets and stale marks in every branch. Branch rows whose
/// caller left a branch are removed by `gc_pending_branch_call_edges` and
/// `gc_unreachable_branch_call_edges`.
fn delete_call_edges_with_branch_targets(conn: &Connection, predicate: &str) -> DbResult<usize> {
    delete_branch_call_edges_for_edges(
        conn,
        &format!("SELECT call_edges.id FROM call_edges WHERE {predicate}"),
    )?;
    let count = conn.execute(&format!("DELETE FROM call_edges WHERE {predicate}"), [])?;
    Ok(count)
}

/// Get database statistics
pub fn get_stats(conn: &Connection) -> DbResult<DbStats> {
    let embedding_count: i64 =
        conn.query_row("SELECT COUNT(*) FROM embeddings", [], |row| row.get(0))?;
    let chunk_count: i64 = conn.query_row("SELECT COUNT(*) FROM chunks", [], |row| row.get(0))?;
    let branch_chunk_count: i64 =
        conn.query_row("SELECT COUNT(*) FROM branch_chunks", [], |row| row.get(0))?;
    let branch_count: i64 = conn.query_row(
        r#"
        SELECT COUNT(*)
        FROM (
            SELECT branch FROM branch_chunks
            UNION
            SELECT branch FROM branch_symbols
        )
        "#,
        [],
        |row| row.get(0),
    )?;
    let symbol_count: i64 = conn.query_row("SELECT COUNT(*) FROM symbols", [], |row| row.get(0))?;
    let call_edge_count: i64 =
        conn.query_row("SELECT COUNT(*) FROM call_edges", [], |row| row.get(0))?;
    Ok(DbStats {
        embedding_count: embedding_count as u64,
        chunk_count: chunk_count as u64,
        branch_chunk_count: branch_chunk_count as u64,
        branch_count: branch_count as u64,
        symbol_count: symbol_count as u64,
        call_edge_count: call_edge_count as u64,
    })
}
/// Count only the two tables the automatic orphan threshold compares. Unlike
/// `get_stats` it reads no branch, symbol or call-edge table, whose size grows
/// with every indexed branch.
pub fn get_orphan_gc_counts(conn: &Connection) -> DbResult<OrphanGcCounts> {
    let (embedding_count, chunk_count): (i64, i64) = conn.query_row(
        "SELECT (SELECT COUNT(*) FROM embeddings), (SELECT COUNT(*) FROM chunks)",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok(OrphanGcCounts {
        embedding_count: embedding_count as u64,
        chunk_count: chunk_count as u64,
    })
}

/// Report which index tables hold any rows, using `EXISTS` probes that stop at
/// the first row instead of counting whole tables.
pub fn get_index_presence(conn: &Connection) -> DbResult<IndexPresence> {
    let (has_chunks, has_symbols, has_embeddings): (bool, bool, bool) = conn.query_row(
        r#"
        SELECT
            EXISTS(SELECT 1 FROM chunks),
            EXISTS(SELECT 1 FROM symbols),
            EXISTS(SELECT 1 FROM embeddings)
        "#,
        [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    Ok(IndexPresence {
        has_chunks,
        has_symbols,
        has_embeddings,
    })
}

pub fn get_chunk_count(conn: &Connection) -> DbResult<u64> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM chunks", [], |row| row.get(0))?;
    Ok(count as u64)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IndexPresence {
    pub has_chunks: bool,
    pub has_symbols: bool,
    pub has_embeddings: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OrphanGcCounts {
    pub embedding_count: u64,
    pub chunk_count: u64,
}

#[derive(Debug, Clone)]
pub struct DbStats {
    pub embedding_count: u64,
    pub chunk_count: u64,
    pub branch_chunk_count: u64,
    pub branch_count: u64,
    pub symbol_count: u64,
    pub call_edge_count: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn setup_test_db() -> (TempDir, Connection) {
        let temp_dir = TempDir::new().unwrap();
        let db_path = temp_dir.path().join("test.db");
        let conn = init_db(&db_path).unwrap();
        (temp_dir, conn)
    }

    fn call_graph_symbol(id: &str, name: &str, language: &str) -> SymbolRow {
        SymbolRow {
            id: id.to_string(),
            file_path: format!("src/{id}"),
            name: name.to_string(),
            kind: "function".to_string(),
            start_line: 1,
            start_col: 0,
            end_line: 5,
            end_col: 0,
            language: language.to_string(),
        }
    }

    fn call_graph_edge(
        id: &str,
        from_symbol_id: &str,
        target_name: &str,
        to_symbol_id: Option<&str>,
    ) -> CallEdgeRow {
        CallEdgeRow {
            id: id.to_string(),
            from_symbol_id: from_symbol_id.to_string(),
            target_name: target_name.to_string(),
            to_symbol_id: to_symbol_id.map(str::to_string),
            call_type: "Call".to_string(),
            confidence: "Direct".to_string(),
            line: 3,
            col: 0,
            is_resolved: to_symbol_id.is_some(),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn upsert_chunk(
        conn: &Connection,
        chunk_id: &str,
        content_hash: &str,
        file_path: &str,
        start_line: u32,
        end_line: u32,
        node_type: Option<&str>,
        name: Option<&str>,
        language: &str,
    ) -> DbResult<()> {
        upsert_chunk_with_blame(
            conn,
            chunk_id,
            content_hash,
            file_path,
            start_line,
            end_line,
            node_type,
            name,
            language,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        )
    }

    #[test]
    fn test_schema_v8_fresh_database() {
        let (_temp_dir, conn) = setup_test_db();
        let version: String = conn
            .query_row(
                "SELECT value FROM metadata WHERE key = 'schema_version'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(version, "8");
    }

    #[test]
    fn test_schema_v8_read_only_accepts_compatible_v6_and_v7() {
        let (temp_dir, conn) = setup_test_db();
        let db_path = temp_dir.path().join("test.db");
        set_metadata(&conn, "schema_version", "7").unwrap();
        drop(conn);

        let read_only = open_db_read_only(&db_path).unwrap();
        drop(read_only);

        let conn = Connection::open(&db_path).unwrap();
        assert_eq!(get_metadata(&conn, "schema_version").unwrap().unwrap(), "7");
        set_metadata(&conn, "schema_version", "6").unwrap();
        drop(conn);

        let read_only = open_db_read_only(&db_path).unwrap();
        drop(read_only);

        let conn = Connection::open(&db_path).unwrap();
        set_metadata(&conn, "schema_version", "5").unwrap();
        drop(conn);

        let error = open_db_read_only(&db_path).err().unwrap();
        assert_eq!(
            error.to_string(),
            "Read-only database schema error: found version 5, expected 8; a writer must migrate the index"
        );
    }

    #[test]
    fn test_schema_v8_migration_preserves_catalog_and_metadata() {
        let temp_dir = TempDir::new().unwrap();
        let db_path = temp_dir.path().join("migration-v6.db");
        let legacy_path = "/legacy/worktree-link/../checkout/src/main.ts";

        {
            let conn = init_db(&db_path).unwrap();
            upsert_embedding(
                &conn,
                "legacy-hash",
                &[1, 2, 3],
                "legacy content",
                "legacy-model",
            )
            .unwrap();
            upsert_chunk(
                &conn,
                "legacy-chunk",
                "legacy-hash",
                legacy_path,
                1,
                3,
                Some("function"),
                Some("legacyFunction"),
                "typescript",
            )
            .unwrap();
            add_chunks_to_branch(&conn, "main", &["legacy-chunk".to_string()]).unwrap();

            upsert_symbol(
                &conn,
                &SymbolRow {
                    id: "legacy-symbol".to_string(),
                    file_path: legacy_path.to_string(),
                    name: "legacyFunction".to_string(),
                    kind: "function".to_string(),
                    start_line: 1,
                    start_col: 0,
                    end_line: 3,
                    end_col: 1,
                    language: "typescript".to_string(),
                },
            )
            .unwrap();
            add_symbols_to_branch(&conn, "main", &["legacy-symbol".to_string()]).unwrap();
            upsert_call_edge(
                &conn,
                &CallEdgeRow {
                    id: "legacy-edge".to_string(),
                    from_symbol_id: "legacy-symbol".to_string(),
                    target_name: "dependency".to_string(),
                    to_symbol_id: None,
                    call_type: "Call".to_string(),
                    confidence: "Direct".to_string(),
                    line: 2,
                    col: 4,
                    is_resolved: false,
                },
            )
            .unwrap();
            set_metadata(&conn, "index.embeddingModel", "legacy-model").unwrap();
            conn.execute_batch(
                r#"
                ALTER TABLE chunks DROP COLUMN document_kind;
                ALTER TABLE chunks DROP COLUMN page_start;
                ALTER TABLE chunks DROP COLUMN page_end;
                ALTER TABLE chunks DROP COLUMN source_text;
                "#,
            )
            .unwrap();
            set_metadata(&conn, "schema_version", "7").unwrap();
        }

        let conn = init_db(&db_path).unwrap();

        assert_eq!(get_metadata(&conn, "schema_version").unwrap().unwrap(), "8");
        assert_eq!(
            get_metadata(&conn, "index.embeddingModel")
                .unwrap()
                .unwrap(),
            "legacy-model"
        );
        assert_eq!(
            get_metadata(&conn, "index.pathStorageVersion").unwrap(),
            None
        );
        let legacy_chunk = get_chunk(&conn, "legacy-chunk").unwrap().unwrap();
        assert_eq!(legacy_chunk.file_path, legacy_path);
        assert_eq!(legacy_chunk.document_kind, None);
        assert_eq!(legacy_chunk.page_start, None);
        assert_eq!(legacy_chunk.page_end, None);
        assert_eq!(legacy_chunk.source_text, None);
        assert_eq!(
            get_symbols_for_branch(&conn, "main").unwrap()[0].file_path,
            legacy_path
        );

        let stats = get_stats(&conn).unwrap();
        assert_eq!(stats.embedding_count, 1);
        assert_eq!(stats.chunk_count, 1);
        assert_eq!(stats.branch_chunk_count, 1);
        assert_eq!(stats.branch_count, 1);
        assert_eq!(stats.symbol_count, 1);
        assert_eq!(stats.call_edge_count, 1);
    }

    #[test]
    fn test_schema_v8_migration_rolls_back_failed_column_additions() {
        let temp_dir = TempDir::new().unwrap();
        let db_path = temp_dir.path().join("migration-v7-failure.db");

        {
            let conn = init_db(&db_path).unwrap();
            conn.execute_batch(
                r#"
                ALTER TABLE chunks DROP COLUMN document_kind;
                ALTER TABLE chunks DROP COLUMN page_start;
                ALTER TABLE chunks DROP COLUMN page_end;
                ALTER TABLE chunks DROP COLUMN source_text;
                CREATE TRIGGER reject_schema_v8
                BEFORE INSERT ON metadata
                WHEN NEW.key = 'schema_version' AND NEW.value = '8'
                BEGIN
                    SELECT RAISE(ABORT, 'injected schema marker failure');
                END;
                "#,
            )
            .unwrap();
            set_metadata(&conn, "schema_version", "7").unwrap();
        }

        assert!(init_db(&db_path).is_err());

        {
            let conn = Connection::open(&db_path).unwrap();
            assert_eq!(get_metadata(&conn, "schema_version").unwrap().unwrap(), "7");
            let document_kind_columns: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM pragma_table_info('chunks') WHERE name = 'document_kind'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(document_kind_columns, 0);
            conn.execute_batch("DROP TRIGGER reject_schema_v8;")
                .unwrap();
        }

        let conn = init_db(&db_path).unwrap();
        assert_eq!(get_metadata(&conn, "schema_version").unwrap().unwrap(), "8");
        let added_columns: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('chunks') WHERE name IN ('document_kind', 'page_start', 'page_end', 'source_text')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(added_columns, 4);
    }

    #[test]
    fn test_schema_v8_migration_is_idempotent_when_columns_already_exist() {
        let temp_dir = TempDir::new().unwrap();
        let db_path = temp_dir.path().join("migration-v7-existing-columns.db");

        {
            let conn = init_db(&db_path).unwrap();
            set_metadata(&conn, "schema_version", "7").unwrap();
        }

        let conn = init_db(&db_path).unwrap();
        assert_eq!(get_metadata(&conn, "schema_version").unwrap().unwrap(), "8");
        let columns: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('chunks') WHERE name IN ('document_kind', 'page_start', 'page_end', 'source_text')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(columns, 4);
    }

    #[test]
    fn test_embedding_operations() {
        let (_temp_dir, conn) = setup_test_db();

        // Insert embedding
        let hash = "abc123";
        let embedding = vec![1u8, 2, 3, 4];
        upsert_embedding(&conn, hash, &embedding, "test content", "test-model").unwrap();

        // Check exists
        assert!(embedding_exists(&conn, hash).unwrap());
        assert!(!embedding_exists(&conn, "nonexistent").unwrap());

        // Get embedding
        let retrieved = get_embedding(&conn, hash).unwrap().unwrap();
        assert_eq!(retrieved, embedding);
    }

    #[test]
    fn test_chunk_operations() {
        let (_temp_dir, conn) = setup_test_db();

        // First insert the embedding
        upsert_embedding(&conn, "hash1", &[1, 2, 3], "content", "model").unwrap();

        // Insert chunk
        upsert_chunk(
            &conn,
            "chunk1",
            "hash1",
            "src/main.rs",
            10,
            20,
            Some("function"),
            Some("main"),
            "rust",
        )
        .unwrap();

        // Get chunk
        let chunk = get_chunk(&conn, "chunk1").unwrap().unwrap();
        assert_eq!(chunk.file_path, "src/main.rs");
        assert_eq!(chunk.start_line, 10);
        assert_eq!(chunk.node_type, Some("function".to_string()));
    }

    #[test]
    fn test_branch_operations() {
        let (_temp_dir, conn) = setup_test_db();

        // Setup
        upsert_embedding(&conn, "hash1", &[1], "c1", "m").unwrap();
        upsert_embedding(&conn, "hash2", &[2], "c2", "m").unwrap();
        upsert_embedding(&conn, "hash3", &[3], "c3", "m").unwrap();

        upsert_chunk(&conn, "c1", "hash1", "f1.rs", 1, 10, None, None, "rust").unwrap();
        upsert_chunk(&conn, "c2", "hash2", "f2.rs", 1, 10, None, None, "rust").unwrap();
        upsert_chunk(&conn, "c3", "hash3", "f3.rs", 1, 10, None, None, "rust").unwrap();

        // Add to branches
        add_chunks_to_branch(&conn, "main", &["c1".to_string(), "c2".to_string()]).unwrap();
        add_chunks_to_branch(&conn, "feature", &["c1".to_string(), "c3".to_string()]).unwrap();

        // Get branch chunks
        let main_chunks = get_branch_chunk_ids(&conn, "main").unwrap();
        assert_eq!(main_chunks.len(), 2);

        // Get delta
        let delta = get_branch_delta(&conn, "feature", "main").unwrap();
        assert_eq!(delta.added, vec!["c3".to_string()]);
        assert_eq!(delta.removed, vec!["c2".to_string()]);
    }

    #[test]
    fn test_garbage_collection() {
        let (_temp_dir, conn) = setup_test_db();

        // Create orphaned embedding
        upsert_embedding(&conn, "orphan", &[1], "orphan content", "m").unwrap();
        upsert_embedding(&conn, "used", &[2], "used content", "m").unwrap();

        // Create chunk using one embedding
        upsert_chunk(&conn, "c1", "used", "f1.rs", 1, 10, None, None, "rust").unwrap();
        add_chunks_to_branch(&conn, "main", &["c1".to_string()]).unwrap();

        // GC should remove orphan
        let removed = gc_orphan_embeddings(&conn).unwrap();
        assert_eq!(removed, 1);

        assert!(!embedding_exists(&conn, "orphan").unwrap());
        assert!(embedding_exists(&conn, "used").unwrap());
    }

    #[test]
    fn test_symbol_operations() {
        let (_temp_dir, conn) = setup_test_db();

        let symbol = SymbolRow {
            id: "sym1".to_string(),
            file_path: "src/main.ts".to_string(),
            name: "handleRequest".to_string(),
            kind: "function".to_string(),
            start_line: 10,
            start_col: 0,
            end_line: 25,
            end_col: 1,
            language: "typescript".to_string(),
        };

        // Insert
        upsert_symbol(&conn, &symbol).unwrap();

        // Get by file
        let symbols = get_symbols_by_file(&conn, "src/main.ts").unwrap();
        assert_eq!(symbols.len(), 1);
        assert_eq!(symbols[0].name, "handleRequest");
        assert_eq!(symbols[0].kind, "function");
        assert_eq!(symbols[0].start_line, 10);

        // Get by name
        let found = get_symbol_by_name(&conn, "handleRequest", "src/main.ts").unwrap();
        assert!(found.is_some());
        assert_eq!(found.unwrap().id, "sym1");

        let by_name = get_symbols_by_name(&conn, "handleRequest").unwrap();
        assert_eq!(by_name.len(), 1);
        assert_eq!(by_name[0].id, "sym1");

        let by_name_ci = get_symbols_by_name_ci(&conn, "handlerequest").unwrap();
        assert_eq!(by_name_ci.len(), 1);
        assert_eq!(by_name_ci[0].id, "sym1");

        // Not found
        let missing = get_symbol_by_name(&conn, "missing", "src/main.ts").unwrap();
        assert!(missing.is_none());

        // Delete by file
        let deleted = delete_symbols_by_file(&conn, "src/main.ts").unwrap();
        assert_eq!(deleted, 1);
        let symbols = get_symbols_by_file(&conn, "src/main.ts").unwrap();
        assert!(symbols.is_empty());
    }

    #[test]
    fn test_symbol_batch_operations() {
        let (_temp_dir, mut conn) = setup_test_db();

        let symbols = vec![
            SymbolRow {
                id: "s1".to_string(),
                file_path: "src/a.ts".to_string(),
                name: "foo".to_string(),
                kind: "function".to_string(),
                start_line: 1,
                start_col: 0,
                end_line: 5,
                end_col: 1,
                language: "typescript".to_string(),
            },
            SymbolRow {
                id: "s2".to_string(),
                file_path: "src/a.ts".to_string(),
                name: "bar".to_string(),
                kind: "function".to_string(),
                start_line: 7,
                start_col: 0,
                end_line: 12,
                end_col: 1,
                language: "typescript".to_string(),
            },
            SymbolRow {
                id: "s3".to_string(),
                file_path: "src/b.ts".to_string(),
                name: "baz".to_string(),
                kind: "class".to_string(),
                start_line: 1,
                start_col: 0,
                end_line: 50,
                end_col: 1,
                language: "typescript".to_string(),
            },
        ];

        upsert_symbols_batch(&mut conn, &symbols).unwrap();

        let file_a = get_symbols_by_file(&conn, "src/a.ts").unwrap();
        assert_eq!(file_a.len(), 2);
        let file_b = get_symbols_by_file(&conn, "src/b.ts").unwrap();
        assert_eq!(file_b.len(), 1);
        assert_eq!(file_b[0].kind, "class");

        let foo = get_symbols_by_name(&conn, "foo").unwrap();
        assert_eq!(foo.len(), 1);
        assert_eq!(foo[0].id, "s1");
    }

    #[test]
    fn test_call_edge_operations() {
        let (_temp_dir, mut conn) = setup_test_db();

        // Setup symbols
        let symbols = vec![
            SymbolRow {
                id: "sym_main".to_string(),
                file_path: "src/main.ts".to_string(),
                name: "main".to_string(),
                kind: "function".to_string(),
                start_line: 1,
                start_col: 0,
                end_line: 10,
                end_col: 1,
                language: "typescript".to_string(),
            },
            SymbolRow {
                id: "sym_helper".to_string(),
                file_path: "src/helper.ts".to_string(),
                name: "helper".to_string(),
                kind: "function".to_string(),
                start_line: 1,
                start_col: 0,
                end_line: 5,
                end_col: 1,
                language: "typescript".to_string(),
            },
        ];
        upsert_symbols_batch(&mut conn, &symbols).unwrap();

        // Add symbols to branch
        add_symbols_to_branch(
            &conn,
            "main",
            &["sym_main".to_string(), "sym_helper".to_string()],
        )
        .unwrap();

        // Create call edge: main -> helper
        let edge = CallEdgeRow {
            id: "edge1".to_string(),
            from_symbol_id: "sym_main".to_string(),
            target_name: "helper".to_string(),
            to_symbol_id: None,
            call_type: "Call".to_string(),
            confidence: "Direct".to_string(),
            line: 5,
            col: 4,
            is_resolved: false,
        };
        upsert_call_edge(&conn, &edge).unwrap();

        // Get callees of main
        let callees = get_callees(&conn, "sym_main", "main", None).unwrap();
        assert_eq!(callees.len(), 1);
        assert_eq!(callees[0].target_name, "helper");
        assert!(!callees[0].is_resolved);

        // Get callers of helper (branch-filtered)
        let callers = get_callers(&conn, "helper", "main", None).unwrap();
        assert_eq!(callers.len(), 1);
        assert_eq!(callers[0].from_symbol_id, "sym_main");

        // Resolve the edge
        resolve_call_edge(&conn, "edge1", "sym_helper").unwrap();
        let callees = get_callees(&conn, "sym_main", "main", None).unwrap();
        assert!(callees[0].is_resolved);
        assert_eq!(callees[0].to_symbol_id, Some("sym_helper".to_string()));

        // Delete by file
        let deleted = delete_call_edges_by_file(&conn, "src/main.ts").unwrap();
        assert_eq!(deleted, 1);
        let callees = get_callees(&conn, "sym_main", "main", None).unwrap();
        assert!(callees.is_empty());
    }

    #[test]
    fn test_callers_match_target_names_using_source_language() {
        let (_temp_dir, mut conn) = setup_test_db();
        let symbols = vec![
            call_graph_symbol("swift_lower_caller", "swiftLowerCaller", "swift"),
            call_graph_symbol("swift_upper_caller", "swiftUpperCaller", "swift"),
            call_graph_symbol("cpp_lower_caller", "cppLowerCaller", "cpp"),
            call_graph_symbol("cpp_upper_caller", "cppUpperCaller", "cpp"),
            call_graph_symbol("php_caller", "phpCaller", "php"),
        ];
        upsert_symbols_batch(&mut conn, &symbols).unwrap();
        add_symbols_to_branch_batch(
            &mut conn,
            "main",
            &symbols
                .iter()
                .map(|symbol| symbol.id.clone())
                .collect::<Vec<_>>(),
        )
        .unwrap();

        let edges = vec![
            call_graph_edge("swift_lower_edge", "swift_lower_caller", "load", None),
            call_graph_edge("swift_upper_edge", "swift_upper_caller", "Load", None),
            call_graph_edge("cpp_lower_edge", "cpp_lower_caller", "render", None),
            call_graph_edge("cpp_upper_edge", "cpp_upper_caller", "Render", None),
            call_graph_edge("php_edge", "php_caller", "handler", None),
        ];
        upsert_call_edges_batch(&mut conn, &edges).unwrap();

        let swift_lower = get_callers(&conn, "load", "main", None).unwrap();
        assert_eq!(swift_lower.len(), 1);
        assert_eq!(swift_lower[0].id, "swift_lower_edge");

        let swift_upper = get_callers(&conn, "Load", "main", Some("Call")).unwrap();
        assert_eq!(swift_upper.len(), 1);
        assert_eq!(swift_upper[0].id, "swift_upper_edge");

        let cpp_lower = get_callers_with_context(&conn, "render", "main", None).unwrap();
        assert_eq!(cpp_lower.len(), 1);
        assert_eq!(cpp_lower[0].id, "cpp_lower_edge");
        assert_eq!(cpp_lower[0].from_symbol_name, "cppLowerCaller");

        let cpp_upper = get_callers_with_context(&conn, "Render", "main", Some("Call")).unwrap();
        assert_eq!(cpp_upper.len(), 1);
        assert_eq!(cpp_upper[0].id, "cpp_upper_edge");

        let php = get_callers_with_context(&conn, "HANDLER", "main", None).unwrap();
        assert_eq!(php.len(), 1);
        assert_eq!(php[0].id, "php_edge");
    }

    #[test]
    fn test_shortest_path_uses_each_source_language_for_name_matching() {
        let (_temp_dir, mut conn) = setup_test_db();
        let symbols = vec![
            call_graph_symbol("swift_start_lower", "start", "swift"),
            call_graph_symbol("swift_start_upper", "Start", "swift"),
            call_graph_symbol("swift_target_lower", "load", "swift"),
            call_graph_symbol("swift_target_upper", "Load", "swift"),
            call_graph_symbol("cpp_entry", "renderEntry", "cpp"),
            call_graph_symbol("cpp_target_lower", "render", "cpp"),
            call_graph_symbol("cpp_target_upper", "Render", "cpp"),
            call_graph_symbol("php_entry", "PhpEntry", "php"),
            call_graph_symbol("php_target", "Handle", "php"),
            call_graph_symbol("swift_bridge_entry", "bridgeEntry", "swift"),
            call_graph_symbol("php_bridge", "PhpBridge", "php"),
            call_graph_symbol("php_bridge_target", "Finish", "php"),
        ];
        upsert_symbols_batch(&mut conn, &symbols).unwrap();
        add_symbols_to_branch_batch(
            &mut conn,
            "main",
            &symbols
                .iter()
                .map(|symbol| symbol.id.clone())
                .collect::<Vec<_>>(),
        )
        .unwrap();

        let edges = vec![
            call_graph_edge(
                "swift_lower_edge",
                "swift_start_lower",
                "load",
                Some("swift_target_lower"),
            ),
            call_graph_edge(
                "swift_upper_edge",
                "swift_start_upper",
                "Load",
                Some("swift_target_upper"),
            ),
            call_graph_edge("cpp_edge", "cpp_entry", "render", None),
            call_graph_edge("php_edge", "php_entry", "handle", None),
            call_graph_edge(
                "swift_bridge_edge",
                "swift_bridge_entry",
                "PhpBridge",
                Some("php_bridge"),
            ),
            call_graph_edge("php_bridge_edge", "php_bridge", "finish", None),
        ];
        upsert_call_edges_batch(&mut conn, &edges).unwrap();

        let swift_lower = find_shortest_path(&conn, "start", "load", "main", 10).unwrap();
        assert_eq!(
            swift_lower
                .iter()
                .map(|hop| hop.symbol_id.as_str())
                .collect::<Vec<_>>(),
            vec!["swift_start_lower", "swift_target_lower"]
        );
        let swift_upper = find_shortest_path(&conn, "Start", "Load", "main", 10).unwrap();
        assert_eq!(
            swift_upper
                .iter()
                .map(|hop| hop.symbol_id.as_str())
                .collect::<Vec<_>>(),
            vec!["swift_start_upper", "swift_target_upper"]
        );
        assert!(find_shortest_path(&conn, "start", "Load", "main", 10)
            .unwrap()
            .is_empty());

        let cpp = find_shortest_path(&conn, "renderEntry", "render", "main", 10).unwrap();
        assert_eq!(
            cpp.iter()
                .map(|hop| hop.symbol_id.as_str())
                .collect::<Vec<_>>(),
            vec!["cpp_entry", "cpp_target_lower"]
        );
        assert!(
            find_shortest_path(&conn, "renderEntry", "Render", "main", 10)
                .unwrap()
                .is_empty()
        );

        let php = find_shortest_path(&conn, "phpentry", "HANDLE", "main", 10).unwrap();
        assert_eq!(
            php.iter()
                .map(|hop| hop.symbol_id.as_str())
                .collect::<Vec<_>>(),
            vec!["php_entry", "php_target"]
        );

        let cross_language =
            find_shortest_path(&conn, "bridgeEntry", "FINISH", "main", 10).unwrap();
        assert_eq!(
            cross_language
                .iter()
                .map(|hop| hop.symbol_id.as_str())
                .collect::<Vec<_>>(),
            vec!["swift_bridge_entry", "php_bridge", "php_bridge_target"]
        );
    }

    #[test]
    fn test_branch_symbols() {
        let (_temp_dir, mut conn) = setup_test_db();

        let symbols = vec![
            SymbolRow {
                id: "s1".to_string(),
                file_path: "src/a.ts".to_string(),
                name: "foo".to_string(),
                kind: "function".to_string(),
                start_line: 1,
                start_col: 0,
                end_line: 5,
                end_col: 1,
                language: "typescript".to_string(),
            },
            SymbolRow {
                id: "s2".to_string(),
                file_path: "src/b.ts".to_string(),
                name: "bar".to_string(),
                kind: "function".to_string(),
                start_line: 1,
                start_col: 0,
                end_line: 5,
                end_col: 1,
                language: "typescript".to_string(),
            },
        ];
        upsert_symbols_batch(&mut conn, &symbols).unwrap();

        // Add to branch
        add_symbols_to_branch_batch(&mut conn, "main", &["s1".to_string(), "s2".to_string()])
            .unwrap();

        let ids = get_branch_symbol_ids(&conn, "main").unwrap();
        assert_eq!(ids.len(), 2);

        // Clear
        let cleared = clear_branch_symbols(&conn, "main").unwrap();
        assert_eq!(cleared, 2);
        let ids = get_branch_symbol_ids(&conn, "main").unwrap();
        assert!(ids.is_empty());
    }

    #[test]
    fn test_gc_symbols_and_edges() {
        let (_temp_dir, mut conn) = setup_test_db();

        // Create symbols
        let symbols = vec![
            SymbolRow {
                id: "used".to_string(),
                file_path: "src/a.ts".to_string(),
                name: "used_fn".to_string(),
                kind: "function".to_string(),
                start_line: 1,
                start_col: 0,
                end_line: 5,
                end_col: 1,
                language: "typescript".to_string(),
            },
            SymbolRow {
                id: "orphan".to_string(),
                file_path: "src/b.ts".to_string(),
                name: "orphan_fn".to_string(),
                kind: "function".to_string(),
                start_line: 1,
                start_col: 0,
                end_line: 5,
                end_col: 1,
                language: "typescript".to_string(),
            },
        ];
        upsert_symbols_batch(&mut conn, &symbols).unwrap();

        // Only add 'used' to a branch
        add_symbols_to_branch(&conn, "main", &["used".to_string()]).unwrap();

        // Create call edges from both
        let edges = vec![
            CallEdgeRow {
                id: "e1".to_string(),
                from_symbol_id: "used".to_string(),
                target_name: "something".to_string(),
                to_symbol_id: None,
                call_type: "Call".to_string(),
                confidence: "Direct".to_string(),
                line: 3,
                col: 4,
                is_resolved: false,
            },
            CallEdgeRow {
                id: "e2".to_string(),
                from_symbol_id: "orphan".to_string(),
                target_name: "other".to_string(),
                to_symbol_id: None,
                call_type: "Call".to_string(),
                confidence: "Direct".to_string(),
                line: 2,
                col: 0,
                is_resolved: false,
            },
        ];
        upsert_call_edges_batch(&mut conn, &edges).unwrap();

        // GC orphan symbols (also cascades to delete orphan call edges from those symbols)
        let removed = gc_orphan_symbols(&conn).unwrap();
        assert_eq!(removed, 1);
        let remaining = get_symbols_by_file(&conn, "src/a.ts").unwrap();
        assert_eq!(remaining.len(), 1);
        let removed_syms = get_symbols_by_file(&conn, "src/b.ts").unwrap();
        assert!(removed_syms.is_empty());
        // gc_orphan_call_edges should find 0 since gc_orphan_symbols already cleaned them
        let removed_edges = gc_orphan_call_edges(&conn).unwrap();
        assert_eq!(removed_edges, 0);
        // Edge from 'used' still exists
        let remaining_edges = get_callees(&conn, "used", "main", None).unwrap();
        assert_eq!(remaining_edges.len(), 1);
    }

    #[test]
    fn test_clear_all_indexed_data() {
        let (_temp_dir, conn) = setup_test_db();

        upsert_embedding(&conn, "hash", &[1, 2, 3, 4], "chunk text", "model").unwrap();
        upsert_chunk(
            &conn,
            "chunk1",
            "hash",
            "src/main.ts",
            1,
            3,
            Some("function"),
            Some("main"),
            "typescript",
        )
        .unwrap();
        add_chunks_to_branch(&conn, "main", &["chunk1".to_string()]).unwrap();

        let symbol = SymbolRow {
            id: "sym1".to_string(),
            file_path: "src/main.ts".to_string(),
            name: "main".to_string(),
            kind: "function".to_string(),
            start_line: 1,
            start_col: 0,
            end_line: 3,
            end_col: 0,
            language: "typescript".to_string(),
        };
        upsert_symbol(&conn, &symbol).unwrap();
        add_symbols_to_branch(&conn, "main", &["sym1".to_string()]).unwrap();

        let edge = CallEdgeRow {
            id: "edge1".to_string(),
            from_symbol_id: "sym1".to_string(),
            target_name: "target".to_string(),
            to_symbol_id: None,
            call_type: "Call".to_string(),
            confidence: "Direct".to_string(),
            line: 2,
            col: 0,
            is_resolved: false,
        };
        upsert_call_edge(&conn, &edge).unwrap();

        clear_all_indexed_data(&conn).unwrap();

        assert!(!embedding_exists(&conn, "hash").unwrap());
        assert!(get_chunk(&conn, "chunk1").unwrap().is_none());
        assert!(get_branch_chunk_ids(&conn, "main").unwrap().is_empty());
        assert!(get_symbols_by_file(&conn, "src/main.ts")
            .unwrap()
            .is_empty());
        assert!(get_branch_symbol_ids(&conn, "main").unwrap().is_empty());
        assert!(get_callees(&conn, "sym1", "main", None).unwrap().is_empty());
    }

    #[test]
    fn test_index_presence_and_chunk_count_track_each_table() {
        let (_temp_dir, conn) = setup_test_db();
        let absent = IndexPresence {
            has_chunks: false,
            has_symbols: false,
            has_embeddings: false,
        };
        assert_eq!(get_index_presence(&conn).unwrap(), absent);
        assert_eq!(get_chunk_count(&conn).unwrap(), 0);

        upsert_embedding(&conn, "hash", &[0u8; 4], "text", "model").unwrap();
        assert_eq!(
            get_index_presence(&conn).unwrap(),
            IndexPresence {
                has_embeddings: true,
                ..absent
            }
        );

        upsert_symbol(&conn, &call_graph_symbol("s1", "alpha", "typescript")).unwrap();
        assert_eq!(
            get_index_presence(&conn).unwrap(),
            IndexPresence {
                has_symbols: true,
                has_embeddings: true,
                ..absent
            }
        );

        upsert_chunk(
            &conn,
            "c1",
            "hash",
            "src/a.ts",
            1,
            5,
            None,
            None,
            "typescript",
        )
        .unwrap();
        upsert_chunk(
            &conn,
            "c2",
            "hash",
            "src/b.ts",
            1,
            5,
            None,
            None,
            "typescript",
        )
        .unwrap();
        assert_eq!(
            get_index_presence(&conn).unwrap(),
            IndexPresence {
                has_chunks: true,
                has_symbols: true,
                has_embeddings: true,
            }
        );
        assert_eq!(get_chunk_count(&conn).unwrap(), 2);
        assert_eq!(
            get_chunk_count(&conn).unwrap(),
            get_stats(&conn).unwrap().chunk_count
        );
    }

    #[test]
    fn test_orphan_gc_counts_match_stats_without_unrelated_tables() {
        let (_temp_dir, conn) = setup_test_db();
        assert_eq!(
            get_orphan_gc_counts(&conn).unwrap(),
            OrphanGcCounts {
                embedding_count: 0,
                chunk_count: 0,
            }
        );

        upsert_embedding(&conn, "shared", &[0u8; 4], "text", "model").unwrap();
        upsert_embedding(&conn, "orphan", &[0u8; 4], "text", "model").unwrap();
        for (chunk_id, file_path) in [("c1", "src/a.ts"), ("c2", "src/b.ts"), ("c3", "src/c.ts")] {
            upsert_chunk(
                &conn,
                chunk_id,
                "shared",
                file_path,
                1,
                5,
                None,
                None,
                "typescript",
            )
            .unwrap();
        }
        add_chunks_to_branch(&conn, "main", &["c1".to_string(), "c2".to_string()]).unwrap();
        upsert_symbol(&conn, &call_graph_symbol("s1", "alpha", "typescript")).unwrap();

        // Three chunks share one embedding, so chunks outnumber embeddings.
        let expected = OrphanGcCounts {
            embedding_count: 2,
            chunk_count: 3,
        };
        assert_eq!(get_orphan_gc_counts(&conn).unwrap(), expected);
        let stats = get_stats(&conn).unwrap();
        assert_eq!(stats.embedding_count, expected.embedding_count);
        assert_eq!(stats.chunk_count, expected.chunk_count);

        // Without the branch, symbol and call-edge tables the full stats
        // fail, while the threshold counts are unaffected.
        conn.execute_batch(
            "DROP TABLE branch_call_edges; DROP TABLE call_edges; DROP TABLE branch_symbols; DROP TABLE symbols; DROP TABLE branch_chunks;",
        )
        .unwrap();
        assert!(get_stats(&conn).is_err());
        assert_eq!(get_orphan_gc_counts(&conn).unwrap(), expected);
    }

    #[test]
    fn test_stats_include_symbols() {
        let (_temp_dir, conn) = setup_test_db();

        // Initially empty
        let stats = get_stats(&conn).unwrap();
        assert_eq!(stats.symbol_count, 0);
        assert_eq!(stats.call_edge_count, 0);

        // Add a symbol and edge
        let symbol = SymbolRow {
            id: "s1".to_string(),
            file_path: "src/a.ts".to_string(),
            name: "test".to_string(),
            kind: "function".to_string(),
            start_line: 1,
            start_col: 0,
            end_line: 5,
            end_col: 1,
            language: "typescript".to_string(),
        };
        upsert_symbol(&conn, &symbol).unwrap();

        let edge = CallEdgeRow {
            id: "e1".to_string(),
            from_symbol_id: "s1".to_string(),
            target_name: "foo".to_string(),
            to_symbol_id: None,
            call_type: "Call".to_string(),
            confidence: "Direct".to_string(),
            line: 3,
            col: 0,
            is_resolved: false,
        };
        upsert_call_edge(&conn, &edge).unwrap();

        let stats = get_stats(&conn).unwrap();
        assert_eq!(stats.symbol_count, 1);
        assert_eq!(stats.call_edge_count, 1);
    }

    #[test]
    fn test_migration_v4_adds_cascade_on_call_edges_and_chunk_name_indexes() {
        let temp_dir = tempfile::tempdir().unwrap();
        let db_path = temp_dir.path().join("migration-v2.db");

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                r#"
                CREATE TABLE metadata (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                CREATE TABLE embeddings (
                    content_hash TEXT PRIMARY KEY,
                    embedding BLOB NOT NULL,
                    chunk_text TEXT NOT NULL,
                    model TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                );
                CREATE TABLE chunks (
                    chunk_id TEXT PRIMARY KEY,
                    content_hash TEXT NOT NULL,
                    file_path TEXT NOT NULL,
                    start_line INTEGER NOT NULL,
                    end_line INTEGER NOT NULL,
                    node_type TEXT,
                    name TEXT,
                    language TEXT NOT NULL
                );
                CREATE TABLE branch_chunks (
                    branch TEXT NOT NULL,
                    chunk_id TEXT NOT NULL,
                    PRIMARY KEY (branch, chunk_id)
                );
                CREATE TABLE symbols (
                    id TEXT PRIMARY KEY,
                    file_path TEXT NOT NULL,
                    name TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    start_line INTEGER NOT NULL,
                    start_col INTEGER NOT NULL,
                    end_line INTEGER NOT NULL,
                    end_col INTEGER NOT NULL,
                    language TEXT NOT NULL
                );
                CREATE TABLE call_edges (
                    id TEXT PRIMARY KEY,
                    from_symbol_id TEXT NOT NULL,
                    target_name TEXT NOT NULL,
                    to_symbol_id TEXT,
                    call_type TEXT NOT NULL,
                    line INTEGER NOT NULL,
                    col INTEGER NOT NULL,
                    is_resolved INTEGER NOT NULL DEFAULT 0,
                    FOREIGN KEY (from_symbol_id) REFERENCES symbols(id)
                );
                CREATE INDEX idx_call_edges_from ON call_edges(from_symbol_id);
                CREATE INDEX idx_call_edges_to ON call_edges(to_symbol_id);
                CREATE INDEX idx_call_edges_target_name ON call_edges(target_name);
                INSERT INTO metadata (key, value) VALUES ('schema_version', '2');
                "#,
            )
            .unwrap();
        }

        let conn = init_db(&db_path).unwrap();

        let schema_version: String = conn
            .query_row(
                "SELECT value FROM metadata WHERE key = 'schema_version'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(schema_version, "8");

        let on_delete: String = conn
            .query_row("PRAGMA foreign_key_list(call_edges)", [], |row| row.get(6))
            .unwrap();
        assert_eq!(on_delete.to_uppercase(), "CASCADE");

        let mut stmt = conn.prepare("PRAGMA index_list('chunks')").unwrap();
        let index_names: Vec<String> = stmt
            .query_map([], |row| row.get(1))
            .unwrap()
            .map(|row| row.unwrap())
            .collect();

        assert!(index_names.iter().any(|name| name == "idx_chunks_name"));
        assert!(index_names
            .iter()
            .any(|name| name == "idx_chunks_name_lower"));
    }

    #[test]
    fn test_foreign_keys_enabled_by_default() {
        let (_temp_dir, conn) = setup_test_db();
        let enabled: i64 = conn
            .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
            .unwrap();
        assert_eq!(enabled, 1);
    }

    #[test]
    fn test_cascade_deletes_call_edges_when_symbol_deleted() {
        let (_temp_dir, mut conn) = setup_test_db();

        let symbols = vec![
            SymbolRow {
                id: "sym_caller".to_string(),
                file_path: "src/main.ts".to_string(),
                name: "main".to_string(),
                kind: "function".to_string(),
                start_line: 1,
                start_col: 0,
                end_line: 10,
                end_col: 1,
                language: "typescript".to_string(),
            },
            SymbolRow {
                id: "sym_target".to_string(),
                file_path: "src/main.ts".to_string(),
                name: "target".to_string(),
                kind: "function".to_string(),
                start_line: 12,
                start_col: 0,
                end_line: 20,
                end_col: 1,
                language: "typescript".to_string(),
            },
        ];
        upsert_symbols_batch(&mut conn, &symbols).unwrap();
        add_symbols_to_branch(
            &conn,
            "main",
            &["sym_caller".to_string(), "sym_target".to_string()],
        )
        .unwrap();

        let edge = CallEdgeRow {
            id: "edge_cascade".to_string(),
            from_symbol_id: "sym_caller".to_string(),
            target_name: "target".to_string(),
            to_symbol_id: None,
            call_type: "Call".to_string(),
            confidence: "Direct".to_string(),
            line: 5,
            col: 2,
            is_resolved: false,
        };
        upsert_call_edge(&conn, &edge).unwrap();
        let before = get_callees(&conn, "sym_caller", "main", None).unwrap();
        assert_eq!(before.len(), 1);

        let deleted = delete_symbols_by_file(&conn, "src/main.ts").unwrap();
        assert_eq!(deleted, 2);

        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM call_edges WHERE id = 'edge_cascade'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 0);
    }
    #[test]
    fn test_get_symbols_for_branch_empty() {
        let (_temp_dir, conn) = setup_test_db();
        let result = get_symbols_for_branch(&conn, "main").unwrap();
        assert!(result.is_empty());
    }

    #[test]
    fn test_get_symbols_for_branch_populated() {
        let (_temp_dir, conn) = setup_test_db();

        let sym1 = SymbolRow {
            id: "s1".to_string(),
            file_path: "src/a.ts".to_string(),
            name: "funcA".to_string(),
            kind: "function".to_string(),
            start_line: 1,
            start_col: 0,
            end_line: 5,
            end_col: 1,
            language: "typescript".to_string(),
        };
        let sym2 = SymbolRow {
            id: "s2".to_string(),
            file_path: "src/b.ts".to_string(),
            name: "funcB".to_string(),
            kind: "function".to_string(),
            start_line: 10,
            start_col: 0,
            end_line: 15,
            end_col: 1,
            language: "typescript".to_string(),
        };
        upsert_symbol(&conn, &sym1).unwrap();
        upsert_symbol(&conn, &sym2).unwrap();
        add_symbols_to_branch(&conn, "main", &["s1".to_string(), "s2".to_string()]).unwrap();

        let result = get_symbols_for_branch(&conn, "main").unwrap();
        assert_eq!(result.len(), 2);
        assert_eq!(result[0].id, "s1");
        assert_eq!(result[1].id, "s2");
    }

    #[test]
    fn test_get_symbols_for_branch_isolation() {
        let (_temp_dir, conn) = setup_test_db();

        let sym1 = SymbolRow {
            id: "s1".to_string(),
            file_path: "src/a.ts".to_string(),
            name: "funcA".to_string(),
            kind: "function".to_string(),
            start_line: 1,
            start_col: 0,
            end_line: 5,
            end_col: 1,
            language: "typescript".to_string(),
        };
        let sym2 = SymbolRow {
            id: "s2".to_string(),
            file_path: "src/b.ts".to_string(),
            name: "funcB".to_string(),
            kind: "function".to_string(),
            start_line: 10,
            start_col: 0,
            end_line: 15,
            end_col: 1,
            language: "typescript".to_string(),
        };
        upsert_symbol(&conn, &sym1).unwrap();
        upsert_symbol(&conn, &sym2).unwrap();
        add_symbols_to_branch(&conn, "main", &["s1".to_string()]).unwrap();
        add_symbols_to_branch(&conn, "feature", &["s2".to_string()]).unwrap();

        let main_result = get_symbols_for_branch(&conn, "main").unwrap();
        assert_eq!(main_result.len(), 1);
        assert_eq!(main_result[0].id, "s1");

        let feature_result = get_symbols_for_branch(&conn, "feature").unwrap();
        assert_eq!(feature_result.len(), 1);
        assert_eq!(feature_result[0].id, "s2");
    }

    #[test]
    fn test_get_symbols_for_files_empty() {
        let (_temp_dir, conn) = setup_test_db();
        let result = get_symbols_for_files(&conn, &[], "main").unwrap();
        assert!(result.is_empty());
    }

    #[test]
    fn test_get_symbols_for_files_single() {
        let (_temp_dir, conn) = setup_test_db();

        let sym1 = SymbolRow {
            id: "s1".to_string(),
            file_path: "src/a.ts".to_string(),
            name: "funcA".to_string(),
            kind: "function".to_string(),
            start_line: 1,
            start_col: 0,
            end_line: 5,
            end_col: 1,
            language: "typescript".to_string(),
        };
        let sym2 = SymbolRow {
            id: "s2".to_string(),
            file_path: "src/b.ts".to_string(),
            name: "funcB".to_string(),
            kind: "function".to_string(),
            start_line: 10,
            start_col: 0,
            end_line: 15,
            end_col: 1,
            language: "typescript".to_string(),
        };
        upsert_symbol(&conn, &sym1).unwrap();
        upsert_symbol(&conn, &sym2).unwrap();
        add_symbols_to_branch(&conn, "main", &["s1".to_string(), "s2".to_string()]).unwrap();

        let result = get_symbols_for_files(&conn, &["src/a.ts".to_string()], "main").unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].id, "s1");
    }

    #[test]
    fn test_get_symbols_for_files_multiple() {
        let (_temp_dir, conn) = setup_test_db();

        let sym1 = SymbolRow {
            id: "s1".to_string(),
            file_path: "src/a.ts".to_string(),
            name: "funcA".to_string(),
            kind: "function".to_string(),
            start_line: 1,
            start_col: 0,
            end_line: 5,
            end_col: 1,
            language: "typescript".to_string(),
        };
        let sym2 = SymbolRow {
            id: "s2".to_string(),
            file_path: "src/b.ts".to_string(),
            name: "funcB".to_string(),
            kind: "function".to_string(),
            start_line: 10,
            start_col: 0,
            end_line: 15,
            end_col: 1,
            language: "typescript".to_string(),
        };
        let sym3 = SymbolRow {
            id: "s3".to_string(),
            file_path: "src/c.ts".to_string(),
            name: "funcC".to_string(),
            kind: "function".to_string(),
            start_line: 20,
            start_col: 0,
            end_line: 25,
            end_col: 1,
            language: "typescript".to_string(),
        };
        upsert_symbol(&conn, &sym1).unwrap();
        upsert_symbol(&conn, &sym2).unwrap();
        upsert_symbol(&conn, &sym3).unwrap();
        add_symbols_to_branch(
            &conn,
            "main",
            &["s1".to_string(), "s2".to_string(), "s3".to_string()],
        )
        .unwrap();

        let result = get_symbols_for_files(
            &conn,
            &["src/a.ts".to_string(), "src/b.ts".to_string()],
            "main",
        )
        .unwrap();
        assert_eq!(result.len(), 2);
        let ids: Vec<String> = result.into_iter().map(|r| r.id).collect();
        assert!(ids.contains(&"s1".to_string()));
        assert!(ids.contains(&"s2".to_string()));
    }

    #[test]
    fn test_get_symbols_for_files_batch_chunking() {
        let (_temp_dir, mut conn) = setup_test_db();

        let mut symbols = Vec::new();
        let mut file_paths = Vec::new();
        let mut symbol_ids = Vec::new();

        for i in 0..1000 {
            let id = format!("s{}", i);
            let file_path = format!("src/f{}.ts", i);
            let sym = SymbolRow {
                id: id.clone(),
                file_path: file_path.clone(),
                name: format!("func{}", i),
                kind: "function".to_string(),
                start_line: i as u32,
                start_col: 0,
                end_line: i as u32 + 1,
                end_col: 10,
                language: "typescript".to_string(),
            };
            symbols.push(sym);
            file_paths.push(file_path);
            symbol_ids.push(id);
        }

        upsert_symbols_batch(&mut conn, &symbols).unwrap();
        add_symbols_to_branch(&conn, "main", &symbol_ids).unwrap();

        let result = get_symbols_for_files(&conn, &file_paths, "main").unwrap();
        assert_eq!(result.len(), 1000);
    }

    fn overlay_rows(conn: &Connection) -> Vec<(String, String, Option<String>, bool)> {
        let mut stmt = conn
            .prepare(
                "SELECT branch, edge_id, to_symbol_id, is_resolved FROM branch_call_edges \
                 ORDER BY branch, edge_id",
            )
            .unwrap();
        stmt.query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
    }

    fn callee_target(conn: &Connection, symbol_id: &str, branch: &str) -> Option<String> {
        let edges = get_callees(conn, symbol_id, branch, None).unwrap();
        assert_eq!(edges.len(), 1, "expected one callee edge on {branch}");
        assert_eq!(edges[0].is_resolved, edges[0].to_symbol_id.is_some());
        edges[0].to_symbol_id.clone()
    }

    fn seed_divergent_graph(conn: &mut Connection, branches: &[&str]) {
        upsert_symbols_batch(
            conn,
            &[
                call_graph_symbol("caller", "caller", "typescript"),
                call_graph_symbol("target_a", "helper", "typescript"),
                call_graph_symbol("target_b", "helper", "typescript"),
            ],
        )
        .unwrap();
        for branch in branches {
            add_symbols_to_branch_batch(conn, branch, &[String::from("caller")]).unwrap();
        }
    }

    fn drop_overlay(conn: &Connection) {
        conn.execute_batch(
            "DROP TRIGGER IF EXISTS branch_call_edges_legacy_write; \
             DROP TRIGGER IF EXISTS branch_call_edges_edge_deleted; \
             DROP TRIGGER IF EXISTS branch_call_edges_member_deleted; \
             DROP TABLE IF EXISTS branch_call_edges_pending_gc; \
             DROP TABLE IF EXISTS branch_call_edges_stale; \
             DROP TABLE branch_call_edges; \
             DELETE FROM metadata WHERE key = 'branch_call_edges_version';",
        )
        .unwrap();
    }

    fn downgrade_overlay_to_marker_1(conn: &Connection) {
        conn.execute_batch(
            "DROP TRIGGER branch_call_edges_legacy_write; \
             DROP TRIGGER branch_call_edges_edge_deleted; \
             DROP TRIGGER branch_call_edges_member_deleted; \
             DROP TABLE branch_call_edges_pending_gc; \
             DROP TABLE branch_call_edges_stale; \
             UPDATE metadata SET value = '1' WHERE key = 'branch_call_edges_version';",
        )
        .unwrap();
    }

    fn stale_rows(conn: &Connection) -> Vec<(String, String)> {
        let mut stmt = conn
            .prepare("SELECT branch, edge_id FROM branch_call_edges_stale ORDER BY branch, edge_id")
            .unwrap();
        stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    }

    fn legacy_target(conn: &Connection, edge_id: &str) -> Option<String> {
        conn.query_row(
            "SELECT to_symbol_id FROM call_edges WHERE id = ?1",
            [edge_id],
            |row| row.get(0),
        )
        .unwrap()
    }

    fn has_legacy_write_trigger(conn: &Connection) -> bool {
        has_schema_object(conn, "trigger", "branch_call_edges_legacy_write").unwrap()
    }

    fn legacy_0_34_write(conn: &Connection, edge: &CallEdgeRow) {
        conn.execute(
            "INSERT OR REPLACE INTO call_edges (id, from_symbol_id, target_name, to_symbol_id, call_type, confidence, line, col, is_resolved) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                edge.id,
                edge.from_symbol_id,
                edge.target_name,
                edge.to_symbol_id,
                edge.call_type,
                edge.confidence,
                edge.line,
                edge.col,
                edge.is_resolved,
            ],
        )
        .unwrap();
    }

    fn pair(branch: &str, edge_id: &str) -> (String, String) {
        (branch.to_string(), edge_id.to_string())
    }

    #[test]
    fn branch_call_edges_migration_preserves_v8_store_and_is_idempotent() {
        let temp_dir = TempDir::new().unwrap();
        let db_path = temp_dir.path().join("v8.db");
        {
            let mut conn = init_db(&db_path).unwrap();
            seed_divergent_graph(&mut conn, &["main"]);
            add_symbols_to_branch_batch(&mut conn, "main", &[String::from("target_a")]).unwrap();
            drop_overlay(&conn);
            upsert_call_edges_batch_for_branch(
                &mut conn,
                &[call_graph_edge(
                    "edge",
                    "caller",
                    "helper",
                    Some("target_a"),
                )],
                None,
            )
            .unwrap();
            assert!(!has_branch_call_edges(&conn).unwrap());
        }

        let legacy_edges = |conn: &Connection| -> Vec<(String, Option<String>, bool)> {
            let mut stmt = conn
                .prepare("SELECT id, to_symbol_id, is_resolved FROM call_edges ORDER BY id")
                .unwrap();
            stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };

        let conn = init_db(&db_path).unwrap();
        assert!(has_branch_call_edges(&conn).unwrap());
        assert_eq!(
            get_metadata(&conn, "branch_call_edges_version")
                .unwrap()
                .as_deref(),
            Some(BRANCH_CALL_EDGES_MARKER_VERSION)
        );
        assert!(has_branch_call_edges_stale(&conn).unwrap());
        assert!(has_legacy_write_trigger(&conn));
        assert!(stale_rows(&conn).is_empty());
        assert_eq!(
            get_metadata(&conn, "schema_version").unwrap().as_deref(),
            Some(SCHEMA_VERSION.to_string().as_str())
        );
        assert_eq!(
            legacy_edges(&conn),
            vec![(String::from("edge"), Some(String::from("target_a")), true)]
        );
        assert!(overlay_rows(&conn).is_empty());
        assert_eq!(
            callee_target(&conn, "caller", "main").as_deref(),
            Some("target_a")
        );
        drop(conn);

        let conn = init_db(&db_path).unwrap();
        assert!(overlay_rows(&conn).is_empty());
        assert_eq!(
            legacy_edges(&conn),
            vec![(String::from("edge"), Some(String::from("target_a")), true)]
        );
        assert_eq!(
            callee_target(&conn, "caller", "main").as_deref(),
            Some("target_a")
        );
    }

    #[test]
    fn branch_call_edges_migration_rolls_back_when_creation_fails() {
        let temp_dir = TempDir::new().unwrap();
        let db_path = temp_dir.path().join("blocked.db");
        {
            let conn = init_db(&db_path).unwrap();
            drop_overlay(&conn);
            conn.execute_batch("CREATE VIEW branch_call_edges AS SELECT 1 AS branch;")
                .unwrap();
        }

        assert!(init_db(&db_path).is_err());

        let conn = Connection::open(&db_path).unwrap();
        assert!(!has_branch_call_edges(&conn).unwrap());
        assert!(!has_branch_call_edges_stale(&conn).unwrap());
        assert!(!has_legacy_write_trigger(&conn));
        assert_eq!(
            get_metadata(&conn, "branch_call_edges_version").unwrap(),
            None
        );
        assert!(conn.is_autocommit());
    }

    #[test]
    fn branch_call_edges_migration_skips_store_without_call_edges() {
        let temp_dir = TempDir::new().unwrap();
        let db_path = temp_dir.path().join("partial.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO metadata (key, value) VALUES ('schema_version', '8');",
            )
            .unwrap();
        }

        let conn = init_db(&db_path).unwrap();
        assert!(!has_branch_call_edges(&conn).unwrap());
        assert!(!has_branch_call_edges_stale(&conn).unwrap());
        assert!(!has_legacy_write_trigger(&conn));
        assert_eq!(
            get_metadata(&conn, "branch_call_edges_version").unwrap(),
            None
        );
        drop(conn);
        assert!(init_db(&db_path).is_ok());
    }

    #[test]
    fn legacy_call_edge_target_reads_only_on_member_branches() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_divergent_graph(&mut conn, &["main", "feature"]);
        add_symbols_to_branch_batch(&mut conn, "main", &[String::from("target_a")]).unwrap();
        upsert_call_edges_batch_for_branch(
            &mut conn,
            &[call_graph_edge(
                "edge",
                "caller",
                "helper",
                Some("target_a"),
            )],
            None,
        )
        .unwrap();

        assert_eq!(
            callee_target(&conn, "caller", "main").as_deref(),
            Some("target_a")
        );
        assert_eq!(callee_target(&conn, "caller", "feature"), None);
        let main_callers = get_callers(&conn, "helper", "main", None).unwrap();
        assert_eq!(main_callers[0].to_symbol_id.as_deref(), Some("target_a"));
        let feature_callers = get_callers(&conn, "helper", "feature", None).unwrap();
        assert_eq!(feature_callers.len(), 1);
        assert_eq!(feature_callers[0].to_symbol_id, None);
        assert!(!feature_callers[0].is_resolved);
    }

    #[test]
    fn divergent_branch_targets_stay_isolated_and_freeze_unwritten_branches() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_divergent_graph(&mut conn, &["main", "feature", "stale"]);
        add_symbols_to_branch_batch(&mut conn, "main", &[String::from("target_a")]).unwrap();
        add_symbols_to_branch_batch(&mut conn, "stale", &[String::from("target_a")]).unwrap();
        add_symbols_to_branch_batch(&mut conn, "feature", &[String::from("target_b")]).unwrap();

        upsert_call_edges_batch_for_branch(
            &mut conn,
            &[call_graph_edge(
                "edge",
                "caller",
                "helper",
                Some("target_a"),
            )],
            Some("main"),
        )
        .unwrap();
        upsert_call_edges_batch_for_branch(
            &mut conn,
            &[call_graph_edge(
                "edge",
                "caller",
                "helper",
                Some("target_b"),
            )],
            Some("feature"),
        )
        .unwrap();

        assert_eq!(
            callee_target(&conn, "caller", "main").as_deref(),
            Some("target_a")
        );
        assert_eq!(
            callee_target(&conn, "caller", "feature").as_deref(),
            Some("target_b")
        );
        assert_eq!(
            callee_target(&conn, "caller", "stale").as_deref(),
            Some("target_a")
        );
        assert_eq!(
            overlay_rows(&conn),
            vec![
                (
                    String::from("feature"),
                    String::from("edge"),
                    Some(String::from("target_b")),
                    true
                ),
                (
                    String::from("main"),
                    String::from("edge"),
                    Some(String::from("target_a")),
                    true
                ),
                (
                    String::from("stale"),
                    String::from("edge"),
                    Some(String::from("target_a")),
                    true
                ),
            ]
        );
        let legacy_target: Option<String> = conn
            .query_row(
                "SELECT to_symbol_id FROM call_edges WHERE id = 'edge'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(legacy_target.as_deref(), Some("target_b"));

        let main_fingerprints = get_call_edge_fingerprints_for_branch(&conn, "main").unwrap();
        let feature_fingerprints = get_call_edge_fingerprints_for_branch(&conn, "feature").unwrap();
        assert_eq!(main_fingerprints.len(), 1);
        assert_ne!(main_fingerprints, feature_fingerprints);

        resolve_call_edge_for_branch(&conn, "edge", "target_a", Some("feature")).unwrap();
        assert_eq!(callee_target(&conn, "caller", "feature"), None);
        assert_eq!(
            callee_target(&conn, "caller", "main").as_deref(),
            Some("target_a")
        );

        upsert_call_edges_batch_for_branch(
            &mut conn,
            &[call_graph_edge("edge", "caller", "helper", None)],
            Some("main"),
        )
        .unwrap();
        assert_eq!(callee_target(&conn, "caller", "main"), None);
        assert_eq!(
            callee_target(&conn, "caller", "stale").as_deref(),
            Some("target_a")
        );
    }

    #[test]
    fn copy_branch_catalog_copies_branch_call_edge_targets() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_divergent_graph(&mut conn, &["main", "feature"]);
        add_symbols_to_branch_batch(&mut conn, "main", &[String::from("target_a")]).unwrap();
        add_symbols_to_branch_batch(&mut conn, "feature", &[String::from("target_b")]).unwrap();
        upsert_call_edges_batch_for_branch(
            &mut conn,
            &[call_graph_edge(
                "edge",
                "caller",
                "helper",
                Some("target_a"),
            )],
            Some("main"),
        )
        .unwrap();
        upsert_call_edges_batch_for_branch(
            &mut conn,
            &[call_graph_edge(
                "edge",
                "caller",
                "helper",
                Some("target_b"),
            )],
            Some("feature"),
        )
        .unwrap();

        copy_branch_catalog(&mut conn, "feature", "seeded").unwrap();

        assert_eq!(
            callee_target(&conn, "caller", "seeded").as_deref(),
            Some("target_b")
        );
        assert_eq!(
            callee_target(&conn, "caller", "main").as_deref(),
            Some("target_a")
        );
        assert!(overlay_rows(&conn).contains(&(
            String::from("seeded"),
            String::from("edge"),
            Some(String::from("target_b")),
            true
        )));
    }

    #[test]
    fn seed_retry_replaces_stale_branch_call_edge_targets() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_divergent_graph(&mut conn, &["main", "feature"]);
        add_symbols_to_branch_batch(&mut conn, "main", &[String::from("target_a")]).unwrap();
        add_symbols_to_branch_batch(
            &mut conn,
            "feature",
            &[String::from("target_a"), String::from("target_b")],
        )
        .unwrap();
        upsert_call_edges_batch_for_branch(
            &mut conn,
            &[call_graph_edge(
                "edge",
                "caller",
                "helper",
                Some("target_b"),
            )],
            Some("feature"),
        )
        .unwrap();
        conn.execute("DELETE FROM branch_call_edges WHERE branch = 'main'", [])
            .unwrap();
        conn.execute(
            "UPDATE call_edges SET to_symbol_id = 'target_a' WHERE id = 'edge'",
            [],
        )
        .unwrap();
        assert_eq!(
            callee_target(&conn, "caller", "main").as_deref(),
            Some("target_a")
        );

        copy_branch_catalog(&mut conn, "feature", "seeded").unwrap();
        assert_eq!(
            callee_target(&conn, "caller", "seeded").as_deref(),
            Some("target_b")
        );

        copy_branch_catalog(&mut conn, "feature", "retried").unwrap();
        clear_branch(&conn, "retried").unwrap();
        conn.execute("DELETE FROM branch_symbols WHERE branch = 'retried'", [])
            .unwrap();
        add_symbols_to_branch_batch(
            &mut conn,
            "retried",
            &[
                String::from("caller"),
                String::from("target_a"),
                String::from("target_b"),
            ],
        )
        .unwrap();
        assert_eq!(
            callee_target(&conn, "caller", "retried").as_deref(),
            Some("target_b")
        );

        copy_branch_catalog(&mut conn, "main", "retried").unwrap();
        assert_eq!(
            callee_target(&conn, "caller", "retried").as_deref(),
            Some("target_a")
        );
        assert!(overlay_rows(&conn).iter().all(|row| row.0 != "retried"));
    }

    #[test]
    fn branch_symbol_deletes_scope_branch_call_edge_targets() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_divergent_graph(&mut conn, &["main", "feature"]);
        for branch in ["main", "feature"] {
            upsert_call_edges_batch_for_branch(
                &mut conn,
                &[call_graph_edge("edge", "caller", "helper", None)],
                Some(branch),
            )
            .unwrap();
        }
        assert_eq!(overlay_rows(&conn).len(), 2);

        delete_branch_symbols_for_branch(&conn, "feature", &[String::from("caller")]).unwrap();
        let remaining: Vec<String> = overlay_rows(&conn).into_iter().map(|row| row.0).collect();
        assert_eq!(remaining, vec![String::from("main")]);

        delete_branch_symbols_by_symbol_ids(&conn, &[String::from("caller")]).unwrap();
        assert!(overlay_rows(&conn).is_empty());
    }

    #[test]
    fn gc_and_clear_remove_unreachable_branch_call_edge_targets() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_divergent_graph(&mut conn, &["main", "feature"]);
        for branch in ["main", "feature"] {
            upsert_call_edges_batch_for_branch(
                &mut conn,
                &[call_graph_edge("edge", "caller", "helper", None)],
                Some(branch),
            )
            .unwrap();
        }

        clear_branch_symbols(&conn, "feature").unwrap();
        assert_eq!(overlay_rows(&conn).len(), 2);
        gc_unreachable_branch_call_edges(&conn, Some("feature")).unwrap();
        let remaining: Vec<String> = overlay_rows(&conn).into_iter().map(|row| row.0).collect();
        assert_eq!(remaining, vec![String::from("main")]);
        assert_eq!(callee_target(&conn, "caller", "main"), None);

        clear_all_indexed_data(&conn).unwrap();
        assert!(overlay_rows(&conn).is_empty());
    }

    #[test]
    fn delete_call_edges_by_file_removes_branch_call_edge_targets() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_divergent_graph(&mut conn, &["main"]);
        upsert_call_edges_batch_for_branch(
            &mut conn,
            &[call_graph_edge("edge", "caller", "helper", None)],
            Some("main"),
        )
        .unwrap();

        assert_eq!(delete_call_edges_by_file(&conn, "src/caller").unwrap(), 1);
        assert!(overlay_rows(&conn).is_empty());
    }

    #[test]
    fn read_only_open_without_overlay_uses_legacy_fallback() {
        let temp_dir = TempDir::new().unwrap();
        let db_path = temp_dir.path().join("readonly.db");
        {
            let mut conn = init_db(&db_path).unwrap();
            seed_divergent_graph(&mut conn, &["main", "feature"]);
            add_symbols_to_branch_batch(&mut conn, "main", &[String::from("target_a")]).unwrap();
            upsert_call_edges_batch_for_branch(
                &mut conn,
                &[call_graph_edge(
                    "edge",
                    "caller",
                    "helper",
                    Some("target_a"),
                )],
                None,
            )
            .unwrap();
            drop_overlay(&conn);
        }

        let conn = open_db_read_only(&db_path).unwrap();
        assert_eq!(
            callee_target(&conn, "caller", "main").as_deref(),
            Some("target_a")
        );
        assert_eq!(callee_target(&conn, "caller", "feature"), None);
        assert_eq!(
            get_call_edge_fingerprints_for_branch(&conn, "main")
                .unwrap()
                .len(),
            1
        );
        assert!(!has_branch_call_edges(&conn).unwrap());
    }

    #[test]
    fn branch_call_edges_marker_1_store_upgrades_to_current_and_reopens_as_no_op() {
        let temp_dir = TempDir::new().unwrap();
        let db_path = temp_dir.path().join("marker1.db");
        {
            let mut conn = init_db(&db_path).unwrap();
            seed_divergent_graph(&mut conn, &["main"]);
            add_symbols_to_branch_batch(&mut conn, "main", &[String::from("target_a")]).unwrap();
            upsert_call_edges_batch_for_branch(
                &mut conn,
                &[call_graph_edge(
                    "edge",
                    "caller",
                    "helper",
                    Some("target_a"),
                )],
                Some("main"),
            )
            .unwrap();
            downgrade_overlay_to_marker_1(&conn);
            assert!(!has_branch_call_edges_stale(&conn).unwrap());
        }

        let conn = init_db(&db_path).unwrap();
        assert_eq!(
            get_metadata(&conn, "branch_call_edges_version")
                .unwrap()
                .as_deref(),
            Some(BRANCH_CALL_EDGES_MARKER_VERSION)
        );
        assert_eq!(
            get_metadata(&conn, "schema_version").unwrap().as_deref(),
            Some(SCHEMA_VERSION.to_string().as_str())
        );
        assert!(has_branch_call_edges_stale(&conn).unwrap());
        assert!(has_legacy_write_trigger(&conn));
        assert_eq!(
            overlay_rows(&conn),
            vec![(
                String::from("main"),
                String::from("edge"),
                Some(String::from("target_a")),
                true
            )]
        );
        let objects_before: Vec<String> = conn
            .prepare("SELECT type || ':' || name FROM sqlite_master ORDER BY type, name")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        drop(conn);

        let conn = init_db(&db_path).unwrap();
        let objects_after: Vec<String> = conn
            .prepare("SELECT type || ':' || name FROM sqlite_master ORDER BY type, name")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(objects_before, objects_after);
        assert_eq!(
            get_metadata(&conn, "branch_call_edges_version")
                .unwrap()
                .as_deref(),
            Some(BRANCH_CALL_EDGES_MARKER_VERSION)
        );
        drop(conn);

        let conn = open_db_read_only(&db_path).unwrap();
        assert!(has_branch_call_edges(&conn).unwrap());
        assert!(has_branch_call_edges_stale(&conn).unwrap());
        assert_eq!(
            callee_target(&conn, "caller", "main").as_deref(),
            Some("target_a")
        );
    }

    #[test]
    fn branch_call_edges_marker_1_upgrade_rolls_back_when_stale_creation_fails() {
        let temp_dir = TempDir::new().unwrap();
        let db_path = temp_dir.path().join("blocked-stale.db");
        {
            let conn = init_db(&db_path).unwrap();
            downgrade_overlay_to_marker_1(&conn);
            conn.execute_batch("CREATE VIEW branch_call_edges_stale AS SELECT 1 AS branch;")
                .unwrap();
        }

        assert!(init_db(&db_path).is_err());

        let conn = Connection::open(&db_path).unwrap();
        assert!(has_branch_call_edges(&conn).unwrap());
        assert!(!has_branch_call_edges_stale(&conn).unwrap());
        assert!(!has_legacy_write_trigger(&conn));
        assert!(!has_schema_object(&conn, "index", "idx_branch_call_edges_stale_edge").unwrap());
        assert_eq!(
            get_metadata(&conn, "branch_call_edges_version")
                .unwrap()
                .as_deref(),
            Some("1")
        );
        assert!(conn.is_autocommit());
    }

    #[test]
    fn legacy_write_pins_sibling_branches_without_overlay_and_marks_them_stale() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_divergent_graph(&mut conn, &["a", "b"]);
        for branch in ["a", "b"] {
            add_symbols_to_branch_batch(
                &mut conn,
                branch,
                &[String::from("target_a"), String::from("target_b")],
            )
            .unwrap();
        }
        legacy_0_34_write(
            &conn,
            &call_graph_edge("edge", "caller", "helper", Some("target_a")),
        );
        assert!(overlay_rows(&conn).is_empty());
        assert!(stale_rows(&conn).is_empty());

        legacy_0_34_write(
            &conn,
            &call_graph_edge("edge", "caller", "helper", Some("target_b")),
        );

        assert_eq!(legacy_target(&conn, "edge").as_deref(), Some("target_b"));
        assert_eq!(
            callee_target(&conn, "caller", "a").as_deref(),
            Some("target_a")
        );
        assert_eq!(
            callee_target(&conn, "caller", "b").as_deref(),
            Some("target_a")
        );
        assert_eq!(
            stale_rows(&conn),
            vec![pair("a", "edge"), pair("b", "edge")]
        );
        assert_eq!(
            get_stale_call_edge_file_paths(&conn, "a").unwrap(),
            vec![String::from("src/caller")]
        );

        legacy_0_34_write(
            &conn,
            &call_graph_edge("edge", "caller", "helper", Some("target_b")),
        );
        assert_eq!(
            stale_rows(&conn),
            vec![pair("a", "edge"), pair("b", "edge")]
        );
    }

    #[test]
    fn legacy_write_to_owning_branch_with_overlay_is_marked_stale_until_branch_rewrite() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_divergent_graph(&mut conn, &["a", "b"]);
        add_symbols_to_branch_batch(
            &mut conn,
            "a",
            &[String::from("target_a"), String::from("target_b")],
        )
        .unwrap();
        add_symbols_to_branch_batch(&mut conn, "b", &[String::from("target_a")]).unwrap();
        upsert_call_edges_batch_for_branch(
            &mut conn,
            &[call_graph_edge(
                "edge",
                "caller",
                "helper",
                Some("target_a"),
            )],
            Some("a"),
        )
        .unwrap();
        upsert_call_edges_batch_for_branch(
            &mut conn,
            &[call_graph_edge(
                "edge",
                "caller",
                "helper",
                Some("target_a"),
            )],
            Some("b"),
        )
        .unwrap();
        assert!(stale_rows(&conn).is_empty());

        legacy_0_34_write(
            &conn,
            &call_graph_edge("edge", "caller", "helper", Some("target_b")),
        );
        assert_eq!(
            callee_target(&conn, "caller", "a").as_deref(),
            Some("target_a")
        );
        assert_eq!(
            callee_target(&conn, "caller", "b").as_deref(),
            Some("target_a")
        );
        assert_eq!(
            stale_rows(&conn),
            vec![pair("a", "edge"), pair("b", "edge")]
        );

        upsert_call_edges_batch_for_branch(
            &mut conn,
            &[call_graph_edge(
                "edge",
                "caller",
                "helper",
                Some("target_b"),
            )],
            Some("a"),
        )
        .unwrap();
        assert_eq!(
            callee_target(&conn, "caller", "a").as_deref(),
            Some("target_b")
        );
        assert_eq!(
            callee_target(&conn, "caller", "b").as_deref(),
            Some("target_a")
        );
        assert_eq!(stale_rows(&conn), vec![pair("b", "edge")]);
        assert_eq!(
            overlay_rows(&conn),
            vec![
                (
                    String::from("a"),
                    String::from("edge"),
                    Some(String::from("target_b")),
                    true
                ),
                (
                    String::from("b"),
                    String::from("edge"),
                    Some(String::from("target_a")),
                    true
                ),
            ]
        );
    }

    #[test]
    fn branch_writer_never_creates_stale_rows() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_divergent_graph(&mut conn, &["main", "feature", "idle"]);
        for branch in ["main", "feature", "idle"] {
            add_symbols_to_branch_batch(
                &mut conn,
                branch,
                &[String::from("target_a"), String::from("target_b")],
            )
            .unwrap();
        }
        upsert_call_edges_batch_for_branch(
            &mut conn,
            &[call_graph_edge(
                "edge",
                "caller",
                "helper",
                Some("target_a"),
            )],
            Some("main"),
        )
        .unwrap();
        upsert_call_edges_batch_for_branch(
            &mut conn,
            &[call_graph_edge(
                "edge",
                "caller",
                "helper",
                Some("target_b"),
            )],
            Some("feature"),
        )
        .unwrap();
        upsert_call_edges_batch_for_branch(
            &mut conn,
            &[call_graph_edge("edge", "caller", "helper", None)],
            Some("main"),
        )
        .unwrap();
        resolve_call_edge_for_branch(&conn, "edge", "target_a", Some("feature")).unwrap();

        assert!(stale_rows(&conn).is_empty());
        assert_eq!(callee_target(&conn, "caller", "main"), None);
        assert_eq!(
            callee_target(&conn, "caller", "feature").as_deref(),
            Some("target_a")
        );
        assert_eq!(
            callee_target(&conn, "caller", "idle").as_deref(),
            Some("target_a")
        );
        assert_eq!(
            get_stale_call_edge_file_paths(&conn, "main").unwrap(),
            Vec::<String>::new()
        );
    }

    #[test]
    fn unscoped_writes_behave_like_legacy_writes() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_divergent_graph(&mut conn, &["a", "b"]);
        for branch in ["a", "b"] {
            add_symbols_to_branch_batch(
                &mut conn,
                branch,
                &[String::from("target_a"), String::from("target_b")],
            )
            .unwrap();
        }
        upsert_call_edges_batch_for_branch(
            &mut conn,
            &[call_graph_edge(
                "edge",
                "caller",
                "helper",
                Some("target_a"),
            )],
            None,
        )
        .unwrap();
        assert!(stale_rows(&conn).is_empty());
        assert!(overlay_rows(&conn).is_empty());

        upsert_call_edges_batch_for_branch(
            &mut conn,
            &[call_graph_edge(
                "edge",
                "caller",
                "helper",
                Some("target_a"),
            )],
            None,
        )
        .unwrap();
        assert!(stale_rows(&conn).is_empty());

        upsert_call_edges_batch_for_branch(
            &mut conn,
            &[call_graph_edge(
                "edge",
                "caller",
                "helper",
                Some("target_b"),
            )],
            None,
        )
        .unwrap();
        assert_eq!(legacy_target(&conn, "edge").as_deref(), Some("target_b"));
        assert_eq!(
            callee_target(&conn, "caller", "a").as_deref(),
            Some("target_a")
        );
        assert_eq!(
            callee_target(&conn, "caller", "b").as_deref(),
            Some("target_a")
        );
        assert_eq!(
            stale_rows(&conn),
            vec![pair("a", "edge"), pair("b", "edge")]
        );
    }

    fn seed_stale_graph(conn: &mut Connection, branches: &[&str]) {
        seed_divergent_graph(conn, branches);
        for branch in branches {
            add_symbols_to_branch_batch(
                conn,
                branch,
                &[String::from("target_a"), String::from("target_b")],
            )
            .unwrap();
        }
        legacy_0_34_write(
            conn,
            &call_graph_edge("edge", "caller", "helper", Some("target_a")),
        );
        legacy_0_34_write(
            conn,
            &call_graph_edge("edge", "caller", "helper", Some("target_b")),
        );
        let expected: Vec<(String, String)> =
            branches.iter().map(|branch| pair(branch, "edge")).collect();
        let mut sorted = expected;
        sorted.sort();
        assert_eq!(stale_rows(conn), sorted);
    }

    #[test]
    fn gc_and_branch_removal_scope_stale_rows() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_stale_graph(&mut conn, &["main", "feature", "gone"]);

        clear_branch_symbols(&conn, "gone").unwrap();
        assert_eq!(stale_rows(&conn).len(), 3);
        gc_unreachable_branch_call_edges(&conn, Some("gone")).unwrap();
        assert_eq!(
            stale_rows(&conn),
            vec![pair("feature", "edge"), pair("main", "edge")]
        );

        delete_branch_symbols_for_branch(&conn, "feature", &[String::from("caller")]).unwrap();
        assert_eq!(stale_rows(&conn), vec![pair("main", "edge")]);

        delete_branch_symbols_by_symbol_ids(&conn, &[String::from("caller")]).unwrap();
        assert!(stale_rows(&conn).is_empty());
    }

    #[test]
    fn clear_all_and_delete_by_file_remove_stale_rows() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_stale_graph(&mut conn, &["main", "feature"]);
        assert_eq!(delete_call_edges_by_file(&conn, "src/caller").unwrap(), 1);
        assert!(stale_rows(&conn).is_empty());
        assert!(overlay_rows(&conn).is_empty());

        let (_temp_dir, mut conn) = setup_test_db();
        seed_stale_graph(&mut conn, &["main"]);
        clear_all_indexed_data(&conn).unwrap();
        assert!(stale_rows(&conn).is_empty());
    }

    #[test]
    fn seeding_copy_replaces_and_copies_stale_rows() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_stale_graph(&mut conn, &["main", "feature"]);
        upsert_call_edges_batch_for_branch(
            &mut conn,
            &[call_graph_edge(
                "edge",
                "caller",
                "helper",
                Some("target_b"),
            )],
            Some("feature"),
        )
        .unwrap();
        assert_eq!(stale_rows(&conn), vec![pair("main", "edge")]);

        copy_branch_catalog(&mut conn, "main", "seeded").unwrap();
        assert_eq!(
            stale_rows(&conn),
            vec![pair("main", "edge"), pair("seeded", "edge")]
        );
        assert_eq!(
            callee_target(&conn, "caller", "seeded").as_deref(),
            Some("target_a")
        );

        copy_branch_catalog(&mut conn, "feature", "seeded").unwrap();
        assert_eq!(stale_rows(&conn), vec![pair("main", "edge")]);
        assert_eq!(
            callee_target(&conn, "caller", "seeded").as_deref(),
            Some("target_b")
        );
    }

    #[test]
    fn stale_file_paths_are_listed_and_cleared_per_branch() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_stale_graph(&mut conn, &["main", "feature"]);
        upsert_symbols_batch(
            &mut conn,
            &[call_graph_symbol("other", "other", "typescript")],
        )
        .unwrap();
        add_symbols_to_branch_batch(&mut conn, "main", &[String::from("other")]).unwrap();
        legacy_0_34_write(
            &conn,
            &call_graph_edge("edge2", "other", "helper", Some("target_a")),
        );
        legacy_0_34_write(&conn, &call_graph_edge("edge2", "other", "helper", None));

        assert_eq!(
            get_stale_call_edge_file_paths(&conn, "main").unwrap(),
            vec![String::from("src/caller"), String::from("src/other")]
        );
        assert_eq!(
            get_stale_call_edge_file_paths(&conn, "feature").unwrap(),
            vec![String::from("src/caller")]
        );
        assert_eq!(
            get_stale_call_edge_file_paths(&conn, "unknown").unwrap(),
            Vec::<String>::new()
        );

        assert_eq!(
            clear_stale_call_edges_for_files(&mut conn, "main", &[]).unwrap(),
            0
        );
        assert_eq!(
            clear_stale_call_edges_for_files(&mut conn, "main", &[String::from("src/caller")])
                .unwrap(),
            1
        );
        assert_eq!(
            stale_rows(&conn),
            vec![pair("feature", "edge"), pair("main", "edge2")]
        );
        assert_eq!(
            clear_stale_call_edges_for_files(
                &mut conn,
                "main",
                &[String::from("src/other"), String::from("src/missing")]
            )
            .unwrap(),
            1
        );
        assert_eq!(stale_rows(&conn), vec![pair("feature", "edge")]);
    }

    #[test]
    fn stale_helpers_tolerate_missing_stale_table() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_divergent_graph(&mut conn, &["main"]);
        drop_overlay(&conn);
        assert_eq!(
            get_stale_call_edge_file_paths(&conn, "main").unwrap(),
            Vec::<String>::new()
        );
        assert_eq!(
            clear_stale_call_edges_for_files(&mut conn, "main", &[String::from("src/caller")])
                .unwrap(),
            0
        );
        legacy_0_34_write(
            &conn,
            &call_graph_edge("edge", "caller", "helper", Some("target_a")),
        );
        legacy_0_34_write(
            &conn,
            &call_graph_edge("edge", "caller", "helper", Some("target_b")),
        );
        assert_eq!(callee_target(&conn, "caller", "main"), None);
    }

    const MARKER_2_LEGACY_WRITE_TRIGGER_SQL: &str = r#"
        CREATE TRIGGER branch_call_edges_legacy_write
        BEFORE INSERT ON call_edges
        WHEN EXISTS (
            SELECT 1 FROM call_edges
            WHERE id = NEW.id AND to_symbol_id IS NOT NEW.to_symbol_id
        )
        BEGIN
            INSERT OR IGNORE INTO branch_call_edges (branch, edge_id, to_symbol_id, is_resolved)
            SELECT bs.branch, ce.id, ce.to_symbol_id, ce.is_resolved
            FROM call_edges ce
            JOIN branch_symbols bs ON bs.symbol_id = ce.from_symbol_id
            WHERE ce.id = NEW.id;
            INSERT OR IGNORE INTO branch_call_edges_stale (branch, edge_id)
            SELECT bs.branch, NEW.id
            FROM call_edges ce
            JOIN branch_symbols bs ON bs.symbol_id = ce.from_symbol_id
            WHERE ce.id = NEW.id;
        END;
    "#;

    fn legacy_write_trigger_sql(conn: &Connection) -> String {
        conn.query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'branch_call_edges_legacy_write'",
            [],
            |row| row.get(0),
        )
        .unwrap()
    }

    fn schema_snapshot(conn: &Connection) -> Vec<(String, Option<String>)> {
        conn.prepare("SELECT type || ':' || name, sql FROM sqlite_master ORDER BY type, name")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    }

    fn overlay(branch: &str, target: &str) -> (String, String, Option<String>, bool) {
        (
            branch.to_string(),
            String::from("edge"),
            Some(target.to_string()),
            true,
        )
    }

    /// Branches `a`, `b` and `e` own overlays to `target_a`, `target_b` and
    /// `target_c`; the shared target is `target_b`; `d` joins afterwards
    /// without an overlay and reads the shared target.
    fn seed_shared_target_b(conn: &mut Connection) {
        let branches = ["a", "b", "d", "e"];
        seed_divergent_graph(conn, &["a", "b", "e"]);
        upsert_symbols_batch(
            conn,
            &[call_graph_symbol("target_c", "helper", "typescript")],
        )
        .unwrap();
        let targets = [
            String::from("target_a"),
            String::from("target_b"),
            String::from("target_c"),
        ];
        for branch in branches {
            add_symbols_to_branch_batch(conn, branch, &targets).unwrap();
        }
        for (branch, target) in [("e", "target_c"), ("a", "target_a"), ("b", "target_b")] {
            upsert_call_edges_batch_for_branch(
                conn,
                &[call_graph_edge("edge", "caller", "helper", Some(target))],
                Some(branch),
            )
            .unwrap();
        }
        add_symbols_to_branch_batch(conn, "d", &[String::from("caller")]).unwrap();
        assert_eq!(legacy_target(conn, "edge").as_deref(), Some("target_b"));
        assert_eq!(
            overlay_rows(conn),
            vec![
                overlay("a", "target_a"),
                overlay("b", "target_b"),
                overlay("e", "target_c"),
            ]
        );
        assert!(stale_rows(conn).is_empty());
    }

    #[test]
    fn legacy_replace_keeps_divergent_overlays_and_marks_them_stale() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_shared_target_b(&mut conn);

        legacy_0_34_write(
            &conn,
            &call_graph_edge("edge", "caller", "helper", Some("target_c")),
        );

        assert_eq!(legacy_target(&conn, "edge").as_deref(), Some("target_c"));
        assert_eq!(
            overlay_rows(&conn),
            vec![
                overlay("a", "target_a"),
                overlay("b", "target_b"),
                overlay("d", "target_b"),
                overlay("e", "target_c"),
            ]
        );
        assert_eq!(
            callee_target(&conn, "caller", "a").as_deref(),
            Some("target_a")
        );
        assert_eq!(
            callee_target(&conn, "caller", "b").as_deref(),
            Some("target_b")
        );
        assert_eq!(
            callee_target(&conn, "caller", "d").as_deref(),
            Some("target_b")
        );
        assert_eq!(
            callee_target(&conn, "caller", "e").as_deref(),
            Some("target_c")
        );
        assert_eq!(
            stale_rows(&conn),
            vec![pair("a", "edge"), pair("b", "edge"), pair("d", "edge")]
        );

        legacy_0_34_write(
            &conn,
            &call_graph_edge("edge", "caller", "helper", Some("target_a")),
        );
        assert_eq!(legacy_target(&conn, "edge").as_deref(), Some("target_a"));
        assert_eq!(
            callee_target(&conn, "caller", "a").as_deref(),
            Some("target_a")
        );
        assert_eq!(
            callee_target(&conn, "caller", "e").as_deref(),
            Some("target_c")
        );
        assert_eq!(
            stale_rows(&conn),
            vec![
                pair("a", "edge"),
                pair("b", "edge"),
                pair("d", "edge"),
                pair("e", "edge")
            ]
        );
    }

    #[test]
    fn legacy_same_target_write_marks_divergent_overlay_stale() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_shared_target_b(&mut conn);

        legacy_0_34_write(
            &conn,
            &call_graph_edge("edge", "caller", "helper", Some("target_b")),
        );

        assert_eq!(legacy_target(&conn, "edge").as_deref(), Some("target_b"));
        assert_eq!(
            overlay_rows(&conn),
            vec![
                overlay("a", "target_a"),
                overlay("b", "target_b"),
                overlay("e", "target_c"),
            ]
        );
        assert_eq!(
            stale_rows(&conn),
            vec![pair("a", "edge"), pair("e", "edge")]
        );
        assert_eq!(
            callee_target(&conn, "caller", "d").as_deref(),
            Some("target_b")
        );

        for branch in ["a", "e"] {
            upsert_call_edges_batch_for_branch(
                &mut conn,
                &[call_graph_edge(
                    "edge",
                    "caller",
                    "helper",
                    Some("target_b"),
                )],
                Some(branch),
            )
            .unwrap();
        }
        assert!(stale_rows(&conn).is_empty());
        for branch in ["a", "b", "d", "e"] {
            assert_eq!(
                callee_target(&conn, "caller", branch).as_deref(),
                Some("target_b")
            );
        }

        legacy_0_34_write(
            &conn,
            &call_graph_edge("edge", "caller", "helper", Some("target_b")),
        );
        assert!(stale_rows(&conn).is_empty());
    }

    #[test]
    fn legacy_reinsert_after_delete_marks_divergent_overlays_stale() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_shared_target_b(&mut conn);

        // 0.34.0 deletes edges whose caller no branch holds
        // (delete_call_edges_by_file, gc_orphan_call_edges); overlays survive.
        conn.execute("DELETE FROM call_edges WHERE id = 'edge'", [])
            .unwrap();
        legacy_0_34_write(
            &conn,
            &call_graph_edge("edge", "caller", "helper", Some("target_c")),
        );

        assert_eq!(legacy_target(&conn, "edge").as_deref(), Some("target_c"));
        assert_eq!(
            overlay_rows(&conn),
            vec![
                overlay("a", "target_a"),
                overlay("b", "target_b"),
                overlay("e", "target_c"),
            ]
        );
        assert_eq!(
            stale_rows(&conn),
            vec![pair("a", "edge"), pair("b", "edge")]
        );
        assert_eq!(
            callee_target(&conn, "caller", "a").as_deref(),
            Some("target_a")
        );
        assert_eq!(
            callee_target(&conn, "caller", "d").as_deref(),
            Some("target_c")
        );
    }

    #[test]
    fn legacy_resolution_only_and_null_target_writes_mark_divergent_overlays_stale() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_shared_target_b(&mut conn);

        let mut unresolved = call_graph_edge("edge", "caller", "helper", Some("target_b"));
        unresolved.is_resolved = false;
        legacy_0_34_write(&conn, &unresolved);

        assert_eq!(
            overlay_rows(&conn),
            vec![
                overlay("a", "target_a"),
                overlay("b", "target_b"),
                overlay("d", "target_b"),
                overlay("e", "target_c"),
            ]
        );
        assert_eq!(
            stale_rows(&conn),
            vec![
                pair("a", "edge"),
                pair("b", "edge"),
                pair("d", "edge"),
                pair("e", "edge")
            ]
        );

        conn.execute("DELETE FROM branch_call_edges_stale", [])
            .unwrap();
        legacy_0_34_write(&conn, &call_graph_edge("edge", "caller", "helper", None));

        assert_eq!(legacy_target(&conn, "edge"), None);
        assert_eq!(overlay_rows(&conn).len(), 4);
        assert_eq!(
            stale_rows(&conn),
            vec![
                pair("a", "edge"),
                pair("b", "edge"),
                pair("d", "edge"),
                pair("e", "edge")
            ]
        );
        assert_eq!(
            callee_target(&conn, "caller", "b").as_deref(),
            Some("target_b")
        );
    }

    #[test]
    fn marker_2_store_replaces_legacy_write_trigger_and_reopens_as_no_op() {
        let temp_dir = TempDir::new().unwrap();
        let db_path = temp_dir.path().join("marker2.db");
        {
            let mut conn = init_db(&db_path).unwrap();
            seed_shared_target_b(&mut conn);
            conn.execute_batch("DROP TRIGGER branch_call_edges_legacy_write;")
                .unwrap();
            conn.execute_batch(MARKER_2_LEGACY_WRITE_TRIGGER_SQL)
                .unwrap();
            set_metadata(&conn, "branch_call_edges_version", "2").unwrap();
            assert!(legacy_write_trigger_sql(&conn).contains("INSERT OR IGNORE"));
        }

        let conn = init_db(&db_path).unwrap();
        assert_eq!(
            get_metadata(&conn, "branch_call_edges_version")
                .unwrap()
                .as_deref(),
            Some(BRANCH_CALL_EDGES_MARKER_VERSION)
        );
        assert_eq!(BRANCH_CALL_EDGES_MARKER_VERSION, "4");
        assert_eq!(
            get_metadata(&conn, "schema_version").unwrap().as_deref(),
            Some(SCHEMA_VERSION.to_string().as_str())
        );
        let trigger_sql = legacy_write_trigger_sql(&conn);
        assert!(!trigger_sql.contains("OR IGNORE"));
        assert!(trigger_sql.contains("NOT EXISTS"));
        assert_eq!(
            overlay_rows(&conn),
            vec![
                overlay("a", "target_a"),
                overlay("b", "target_b"),
                overlay("e", "target_c"),
            ]
        );
        let before = schema_snapshot(&conn);
        drop(conn);

        let mut conn = init_db(&db_path).unwrap();
        assert_eq!(schema_snapshot(&conn), before);
        legacy_0_34_write(
            &conn,
            &call_graph_edge("edge", "caller", "helper", Some("target_c")),
        );
        assert_eq!(
            callee_target(&conn, "caller", "a").as_deref(),
            Some("target_a")
        );
        assert_eq!(
            callee_target(&conn, "caller", "d").as_deref(),
            Some("target_b")
        );
        assert_eq!(
            stale_rows(&conn),
            vec![pair("a", "edge"), pair("b", "edge"), pair("d", "edge")]
        );
        upsert_call_edges_batch_for_branch(
            &mut conn,
            &[call_graph_edge(
                "edge",
                "caller",
                "helper",
                Some("target_c"),
            )],
            Some("a"),
        )
        .unwrap();
        assert_eq!(
            callee_target(&conn, "caller", "a").as_deref(),
            Some("target_c")
        );
        drop(conn);

        let conn = open_db_read_only(&db_path).unwrap();
        assert_eq!(
            callee_target(&conn, "caller", "b").as_deref(),
            Some("target_b")
        );
    }

    #[test]
    fn marker_2_upgrade_rolls_back_when_trigger_creation_fails() {
        let temp_dir = TempDir::new().unwrap();
        let db_path = temp_dir.path().join("blocked-trigger.db");
        {
            let conn = init_db(&db_path).unwrap();
            conn.execute_batch("DROP TRIGGER branch_call_edges_legacy_write;")
                .unwrap();
            conn.execute_batch(MARKER_2_LEGACY_WRITE_TRIGGER_SQL)
                .unwrap();
            set_metadata(&conn, "branch_call_edges_version", "2").unwrap();
            conn.execute_batch(
                "CREATE TRIGGER block_marker BEFORE INSERT ON metadata \
                 WHEN NEW.key = 'branch_call_edges_version' \
                 BEGIN SELECT RAISE(ABORT, 'blocked marker'); END;",
            )
            .unwrap();
        }

        assert!(init_db(&db_path).is_err());

        let conn = Connection::open(&db_path).unwrap();
        assert_eq!(
            get_metadata(&conn, "branch_call_edges_version")
                .unwrap()
                .as_deref(),
            Some("2")
        );
        assert!(legacy_write_trigger_sql(&conn).contains("INSERT OR IGNORE"));
        assert!(conn.is_autocommit());
    }

    #[test]
    fn unscoped_upsert_with_existing_stale_and_overlay_rows_does_not_error() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_shared_target_b(&mut conn);
        legacy_0_34_write(
            &conn,
            &call_graph_edge("edge", "caller", "helper", Some("target_c")),
        );
        let stale_before = stale_rows(&conn);
        assert_eq!(
            stale_before,
            vec![pair("a", "edge"), pair("b", "edge"), pair("d", "edge")]
        );

        for target in [Some("target_a"), None, Some("target_b")] {
            upsert_call_edges_batch_for_branch(
                &mut conn,
                &[call_graph_edge("edge", "caller", "helper", target)],
                None,
            )
            .unwrap();
        }

        assert_eq!(legacy_target(&conn, "edge").as_deref(), Some("target_b"));
        assert_eq!(
            overlay_rows(&conn),
            vec![
                overlay("a", "target_a"),
                overlay("b", "target_b"),
                overlay("d", "target_b"),
                overlay("e", "target_c"),
            ]
        );
        assert_eq!(
            stale_rows(&conn),
            vec![
                pair("a", "edge"),
                pair("b", "edge"),
                pair("d", "edge"),
                pair("e", "edge")
            ]
        );
    }

    #[test]
    fn branch_writer_never_fires_legacy_trigger_against_divergent_overlays() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_shared_target_b(&mut conn);

        for (branch, target) in [
            ("a", Some("target_a")),
            ("d", Some("target_c")),
            ("a", Some("target_b")),
            ("e", None),
            ("b", Some("target_b")),
        ] {
            upsert_call_edges_batch_for_branch(
                &mut conn,
                &[call_graph_edge("edge", "caller", "helper", target)],
                Some(branch),
            )
            .unwrap();
            assert!(
                stale_rows(&conn).is_empty(),
                "branch write on {branch} created stale rows"
            );
        }
        assert_eq!(
            callee_target(&conn, "caller", "a").as_deref(),
            Some("target_b")
        );
        assert_eq!(
            callee_target(&conn, "caller", "d").as_deref(),
            Some("target_c")
        );
        assert_eq!(callee_target(&conn, "caller", "e"), None);
    }

    fn sorted_rowids(conn: &Connection, sql: &str) -> Vec<i64> {
        let mut stmt = conn.prepare(sql).unwrap();
        let mut ids = stmt
            .query_map([], |row| row.get::<_, i64>(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        ids.sort();
        ids
    }

    fn table_count(conn: &Connection, table: &str) -> i64 {
        conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .unwrap()
    }

    /// Runs `gc` and checks it deleted exactly the rows the pre-0.38.2-gd.4
    /// `NOT IN (SELECT DISTINCT ...)` predicate selects.
    fn assert_gc_matches_not_in(
        conn: &Connection,
        table: &str,
        legacy_predicate: &str,
        gc: fn(&Connection) -> DbResult<usize>,
    ) {
        let before = sorted_rowids(conn, &format!("SELECT rowid FROM {table}"));
        let doomed = sorted_rowids(
            conn,
            &format!("SELECT rowid FROM {table} WHERE {legacy_predicate}"),
        );
        let deleted = gc(conn).unwrap();
        let after = sorted_rowids(conn, &format!("SELECT rowid FROM {table}"));
        let expected: Vec<i64> = before
            .into_iter()
            .filter(|id| !doomed.contains(id))
            .collect();
        assert_eq!(after, expected, "{table}: {legacy_predicate}");
        assert_eq!(deleted, doomed.len(), "{table}: {legacy_predicate}");
    }

    const LEGACY_ORPHAN_CHUNKS: &str =
        "chunk_id NOT IN (SELECT DISTINCT chunk_id FROM branch_chunks)";
    const LEGACY_ORPHAN_EMBEDDINGS: &str =
        "content_hash NOT IN (SELECT DISTINCT content_hash FROM chunks)";
    const LEGACY_ORPHAN_SYMBOLS: &str = "id NOT IN (SELECT DISTINCT symbol_id FROM branch_symbols)";
    const LEGACY_ORPHAN_CALL_EDGES: &str =
        "from_symbol_id NOT IN (SELECT DISTINCT id FROM symbols)";

    #[test]
    fn get_all_branches_matches_union_of_branch_catalogs() {
        let (_temp_dir, conn) = setup_test_db();
        assert!(get_all_branches(&conn).unwrap().is_empty());

        conn.execute_batch(
            "INSERT INTO branch_chunks (branch, chunk_id) VALUES \
                ('main', 'c1'), ('main', 'c2'), ('feature/x', 'c1'), ('Zeta', 'c3'), ('', 'c4'); \
             INSERT INTO branch_symbols (branch, symbol_id) VALUES \
                ('main', 's1'), ('symbols-only', 's1'), ('symbols-only', 's2'), \
                ('feature/x', 's2'), ('é-branch', 's3');",
        )
        .unwrap();

        let mut legacy = {
            let mut stmt = conn
                .prepare("SELECT branch FROM branch_chunks UNION SELECT branch FROM branch_symbols")
                .unwrap();
            stmt.query_map([], |row| row.get::<_, String>(0))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };
        legacy.sort();
        let mut branches = get_all_branches(&conn).unwrap();
        branches.sort();
        assert_eq!(branches, legacy);
        assert_eq!(branches.len(), 6);

        conn.execute("DELETE FROM branch_chunks", []).unwrap();
        let mut symbol_only = get_all_branches(&conn).unwrap();
        symbol_only.sort();
        assert_eq!(
            symbol_only,
            vec!["feature/x", "main", "symbols-only", "é-branch"]
        );
    }

    fn assert_get_all_branches_seeks(conn: &Connection, variant: &str) {
        let mut stmt = conn
            .prepare(&format!("EXPLAIN QUERY PLAN {GET_ALL_BRANCHES_SQL}"))
            .unwrap();
        let details = stmt
            .query_map([], |row| row.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        for table in ["branch_chunks", "branch_symbols"] {
            assert!(
                details
                    .iter()
                    .all(|detail| !detail.starts_with(&format!("SCAN {table}"))),
                "{variant}: {table} is scanned: {details:?}"
            );
            assert!(
                details
                    .iter()
                    .any(|detail| detail.starts_with(&format!("SEARCH {table} USING"))),
                "{variant}: {table} is not seeked: {details:?}"
            );
        }
    }

    #[test]
    fn get_all_branches_seeks_the_branch_leading_keys_in_every_schema_variant() {
        let (temp_dir, conn) = setup_test_db();
        assert_get_all_branches_seeks(&conn, "fresh");

        // A store from before the call-edge overlay, migrated on open.
        drop_overlay(&conn);
        drop(conn);
        let conn = init_db(&temp_dir.path().join("test.db")).unwrap();
        assert_get_all_branches_seeks(&conn, "migrated");

        // Only the (branch, id) primary keys, as a writer without the branch indexes leaves.
        conn.execute_batch(
            "DROP INDEX idx_branch_chunks_branch; DROP INDEX idx_branch_symbols_branch;",
        )
        .unwrap();
        assert_get_all_branches_seeks(&conn, "primary keys only");
    }

    #[test]
    fn orphan_gcs_keep_not_in_null_semantics() {
        let (_temp_dir, mut conn) = setup_test_db();
        for hash in ["h_live", "h_dead", "h_null"] {
            upsert_embedding(&conn, hash, &[1, 2, 3], "content", "model").unwrap();
        }
        conn.execute(
            "UPDATE embeddings SET content_hash = NULL WHERE content_hash = 'h_null'",
            [],
        )
        .unwrap();
        for chunk_id in ["c_live", "c_dead", "c_null"] {
            upsert_chunk(
                &conn,
                chunk_id,
                "h_live",
                "src/a.rs",
                1,
                2,
                Some("function"),
                Some(chunk_id),
                "rust",
            )
            .unwrap();
        }
        conn.execute(
            "UPDATE chunks SET chunk_id = NULL WHERE chunk_id = 'c_null'",
            [],
        )
        .unwrap();
        add_chunks_to_branch(&conn, "main", &[String::from("c_live")]).unwrap();
        upsert_symbols_batch(
            &mut conn,
            &[
                call_graph_symbol("s_live", "live", "rust"),
                call_graph_symbol("s_dead", "dead", "rust"),
                call_graph_symbol("s_null", "null", "rust"),
            ],
        )
        .unwrap();
        conn.execute("UPDATE symbols SET id = NULL WHERE id = 's_null'", [])
            .unwrap();
        add_symbols_to_branch_batch(&mut conn, "main", &[String::from("s_live")]).unwrap();

        // A NULL key survives while the referencing table has rows.
        assert_gc_matches_not_in(&conn, "chunks", LEGACY_ORPHAN_CHUNKS, gc_orphan_chunks);
        assert_gc_matches_not_in(
            &conn,
            "embeddings",
            LEGACY_ORPHAN_EMBEDDINGS,
            gc_orphan_embeddings,
        );
        assert_gc_matches_not_in(&conn, "symbols", LEGACY_ORPHAN_SYMBOLS, gc_orphan_symbols);
        assert_eq!(table_count(&conn, "chunks"), 2);
        assert_eq!(table_count(&conn, "embeddings"), 2);
        assert_eq!(table_count(&conn, "symbols"), 2);

        // NOT IN over an empty set is true, so NULL keys go too.
        conn.execute_batch("DELETE FROM branch_chunks; DELETE FROM branch_symbols;")
            .unwrap();
        assert_gc_matches_not_in(&conn, "chunks", LEGACY_ORPHAN_CHUNKS, gc_orphan_chunks);
        assert_gc_matches_not_in(
            &conn,
            "embeddings",
            LEGACY_ORPHAN_EMBEDDINGS,
            gc_orphan_embeddings,
        );
        assert_gc_matches_not_in(&conn, "symbols", LEGACY_ORPHAN_SYMBOLS, gc_orphan_symbols);
        assert_eq!(table_count(&conn, "chunks"), 0);
        assert_eq!(table_count(&conn, "embeddings"), 0);
        assert_eq!(table_count(&conn, "symbols"), 0);
    }

    #[test]
    fn gc_orphan_call_edges_deletes_nothing_while_a_symbol_id_is_null() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_divergent_graph(&mut conn, &["main"]);
        conn.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
        legacy_0_34_write(&conn, &call_graph_edge("kept", "caller", "helper", None));
        legacy_0_34_write(&conn, &call_graph_edge("orphan", "ghost", "helper", None));
        conn.execute("UPDATE symbols SET id = NULL WHERE id = 'target_b'", [])
            .unwrap();

        assert_gc_matches_not_in(
            &conn,
            "call_edges",
            LEGACY_ORPHAN_CALL_EDGES,
            gc_orphan_call_edges,
        );
        assert_eq!(table_count(&conn, "call_edges"), 2);

        conn.execute("UPDATE symbols SET id = 'target_b' WHERE id IS NULL", [])
            .unwrap();
        assert_gc_matches_not_in(
            &conn,
            "call_edges",
            LEGACY_ORPHAN_CALL_EDGES,
            gc_orphan_call_edges,
        );
        assert_eq!(table_count(&conn, "call_edges"), 1);
    }

    fn overlay_keys(conn: &Connection) -> Vec<(String, String)> {
        overlay_rows(conn)
            .into_iter()
            .map(|row| (row.0, row.1))
            .collect()
    }

    /// `seed_stale_graph` plus an edge `kept` whose caller stays in `main`.
    fn seed_stale_graph_with_kept_edge(conn: &mut Connection, branches: &[&str]) {
        seed_stale_graph(conn, branches);
        upsert_symbols_batch(conn, &[call_graph_symbol("keeper", "keeper", "typescript")]).unwrap();
        add_symbols_to_branch_batch(conn, "main", &[String::from("keeper")]).unwrap();
        upsert_call_edges_batch_for_branch(
            conn,
            &[call_graph_edge(
                "kept",
                "keeper",
                "helper",
                Some("target_a"),
            )],
            Some("main"),
        )
        .unwrap();
        conn.execute(
            "INSERT OR IGNORE INTO branch_call_edges_stale (branch, edge_id) VALUES ('main', 'kept')",
            [],
        )
        .unwrap();
    }

    #[test]
    fn gc_orphan_symbols_drops_deleted_edges_targets_in_every_branch() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_stale_graph_with_kept_edge(&mut conn, &["main", "feature"]);
        assert!(overlay_keys(&conn).contains(&pair("feature", "edge")));

        // The caller leaves every branch without per-symbol overlay cleanup.
        conn.execute("DELETE FROM branch_symbols WHERE symbol_id = 'caller'", [])
            .unwrap();
        gc_orphan_symbols(&conn).unwrap();

        assert_eq!(overlay_keys(&conn), vec![pair("main", "kept")]);
        assert_eq!(stale_rows(&conn), vec![pair("main", "kept")]);
        assert_eq!(table_count(&conn, "call_edges"), 1);
    }

    #[test]
    fn gc_orphan_call_edges_drops_deleted_edges_targets_in_every_branch() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_stale_graph_with_kept_edge(&mut conn, &["main", "feature"]);

        conn.execute_batch("PRAGMA foreign_keys = OFF; DELETE FROM symbols WHERE id = 'caller';")
            .unwrap();
        assert_eq!(gc_orphan_call_edges(&conn).unwrap(), 1);

        assert_eq!(overlay_keys(&conn), vec![pair("main", "kept")]);
        assert_eq!(stale_rows(&conn), vec![pair("main", "kept")]);
    }

    #[test]
    fn orphan_gcs_drain_queued_rows_and_leave_other_branches_rows() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_stale_graph_with_kept_edge(&mut conn, &["main", "feature", "gone"]);
        let overlays = overlay_keys(&conn);

        clear_branch_symbols(&conn, "gone").unwrap();
        assert_eq!(pending_gc_keys(&conn), vec![pair("gone", "edge")]);
        gc_orphan_symbols(&conn).unwrap();

        let expected: Vec<(String, String)> =
            overlays.into_iter().filter(|row| row.0 != "gone").collect();
        assert_eq!(overlay_keys(&conn), expected);
        assert_eq!(
            stale_rows(&conn),
            vec![
                pair("feature", "edge"),
                pair("main", "edge"),
                pair("main", "kept")
            ]
        );
        assert!(pending_gc_keys(&conn).is_empty());
        assert_eq!(
            gc_unreachable_branch_call_edges(&conn, Some("gone")).unwrap(),
            0
        );
    }

    #[test]
    fn membership_deletes_that_drop_overlay_rows_first_queue_nothing() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_stale_graph_with_kept_edge(&mut conn, &["main", "feature"]);

        delete_branch_symbols_for_branch(&conn, "feature", &[String::from("caller")]).unwrap();
        delete_branch_symbols_by_symbol_ids(&conn, &[String::from("caller")]).unwrap();
        gc_orphan_symbols(&conn).unwrap();

        assert!(pending_gc_keys(&conn).is_empty());
        assert_eq!(overlay_keys(&conn), vec![pair("main", "kept")]);
    }

    #[test]
    fn branch_call_edge_gcs_work_without_overlay_tables() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_stale_graph_with_kept_edge(&mut conn, &["main", "feature"]);
        downgrade_overlay_to_marker_1(&conn);
        clear_branch_symbols(&conn, "feature").unwrap();
        assert_eq!(
            gc_unreachable_branch_call_edges(&conn, Some("feature")).unwrap(),
            1
        );
        conn.execute("DELETE FROM branch_symbols WHERE symbol_id = 'caller'", [])
            .unwrap();
        gc_orphan_symbols(&conn).unwrap();
        assert_eq!(overlay_keys(&conn), vec![pair("main", "kept")]);

        let (_temp_dir, mut conn) = setup_test_db();
        seed_stale_graph_with_kept_edge(&mut conn, &["main"]);
        drop_overlay(&conn);
        conn.execute("DELETE FROM branch_symbols WHERE symbol_id = 'caller'", [])
            .unwrap();
        assert_eq!(
            gc_unreachable_branch_call_edges(&conn, Some("main")).unwrap(),
            0
        );
        assert_eq!(gc_orphan_symbols(&conn).unwrap(), 1);
        assert_eq!(gc_orphan_call_edges(&conn).unwrap(), 0);
        assert_eq!(table_count(&conn, "call_edges"), 1);
    }

    fn pending_gc_keys(conn: &Connection) -> Vec<(String, String)> {
        let mut stmt = conn
            .prepare(
                "SELECT branch, edge_id FROM branch_call_edges_pending_gc ORDER BY branch, edge_id",
            )
            .unwrap();
        stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    }

    /// gd.4 refreshes `main`: its orphan GCs drain the queue; no all-branch sweep.
    fn refresh_main_gcs(conn: &Connection) {
        gc_orphan_symbols(conn).unwrap();
        gc_orphan_call_edges(conn).unwrap();
    }

    /// Forget the queue, as for rows a writer orphaned before the queue existed.
    fn forget_pending_gc(conn: &Connection) {
        conn.execute("DELETE FROM branch_call_edges_pending_gc", [])
            .unwrap();
    }

    #[test]
    fn maintenance_sweep_removes_unqueued_rows_of_an_edge_a_0_34_writer_deleted() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_stale_graph_with_kept_edge(&mut conn, &["main", "feature"]);

        // 0.34.0 deletes the shared edge and leaves every branch's rows for it.
        conn.execute("DELETE FROM call_edges WHERE id = 'edge'", [])
            .unwrap();
        forget_pending_gc(&conn);
        refresh_main_gcs(&conn);
        assert_eq!(
            overlay_keys(&conn),
            vec![
                pair("feature", "edge"),
                pair("main", "edge"),
                pair("main", "kept")
            ]
        );
        assert!(get_callees(&conn, "caller", "feature", None)
            .unwrap()
            .is_empty());

        assert_eq!(gc_unreachable_branch_call_edges(&conn, None).unwrap(), 2);
        assert_eq!(overlay_keys(&conn), vec![pair("main", "kept")]);
        assert_eq!(stale_rows(&conn), vec![pair("main", "kept")]);
        assert_eq!(
            callee_target(&conn, "keeper", "main").as_deref(),
            Some("target_a")
        );
    }

    #[test]
    fn maintenance_sweep_removes_unqueued_rows_of_a_caller_a_0_34_writer_dropped() {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_stale_graph_with_kept_edge(&mut conn, &["main", "feature"]);
        let main_target = callee_target(&conn, "caller", "main");

        // 0.34.0 rewrites `feature` without the caller; the shared edge lives on in `main`.
        clear_branch_symbols(&conn, "feature").unwrap();
        add_symbols_to_branch_batch(
            &mut conn,
            "feature",
            &[String::from("target_a"), String::from("target_b")],
        )
        .unwrap();
        forget_pending_gc(&conn);
        refresh_main_gcs(&conn);
        assert!(get_callees(&conn, "caller", "feature", None)
            .unwrap()
            .is_empty());
        assert!(overlay_keys(&conn).contains(&pair("feature", "edge")));

        // The sweep also empties the queue: no unreachable row is left to name.
        clear_branch_symbols(&conn, "main").unwrap();
        add_symbols_to_branch_batch(
            &mut conn,
            "main",
            &[
                String::from("caller"),
                String::from("keeper"),
                String::from("target_a"),
                String::from("target_b"),
            ],
        )
        .unwrap();
        assert!(!pending_gc_keys(&conn).is_empty());
        assert_eq!(gc_unreachable_branch_call_edges(&conn, None).unwrap(), 1);
        assert!(pending_gc_keys(&conn).is_empty());
        assert_eq!(
            overlay_keys(&conn),
            vec![pair("main", "edge"), pair("main", "kept")]
        );
        assert_eq!(
            stale_rows(&conn),
            vec![pair("main", "edge"), pair("main", "kept")]
        );
        assert_eq!(callee_target(&conn, "caller", "main"), main_target);
    }

    type BranchGraphState = (
        Vec<(String, String, Option<String>, bool)>,
        Vec<(String, String)>,
        Vec<(String, Vec<Option<String>>)>,
    );

    /// Overlay rows, stale marks, and each branch's callee targets of `caller`.
    fn branch_graph_state(conn: &Connection) -> BranchGraphState {
        let reads = ["a", "b", "d", "e"]
            .iter()
            .map(|branch| {
                let targets = get_callees(conn, "caller", branch, None)
                    .unwrap()
                    .into_iter()
                    .map(|edge| edge.to_symbol_id)
                    .collect();
                (branch.to_string(), targets)
            })
            .collect();
        (overlay_rows(conn), stale_rows(conn), reads)
    }

    /// Run `scenario` on `seed_shared_target_b` with gd.4's refresh, which
    /// drains the queue, and again on a store without the queue whose refresh
    /// sweeps every branch, as refresh did before gd.4. Both must leave the same
    /// rows and reads; returns gd.4's.
    fn assert_refresh_matches_all_branch_sweep(
        scenario: impl Fn(&mut Connection, &dyn Fn(&Connection)),
    ) -> BranchGraphState {
        let (_temp_dir, mut conn) = setup_test_db();
        seed_shared_target_b(&mut conn);
        scenario(&mut conn, &refresh_main_gcs);
        let drained = branch_graph_state(&conn);

        let (_temp_dir, mut conn) = setup_test_db();
        seed_shared_target_b(&mut conn);
        conn.execute_batch(
            "DROP TRIGGER branch_call_edges_edge_deleted; \
             DROP TRIGGER branch_call_edges_member_deleted; \
             DROP TABLE branch_call_edges_pending_gc;",
        )
        .unwrap();
        scenario(&mut conn, &|conn: &Connection| {
            gc_orphan_symbols(conn).unwrap();
            gc_unreachable_branch_call_edges(conn, None).unwrap();
            gc_orphan_call_edges(conn).unwrap();
            gc_unreachable_branch_call_edges(conn, None).unwrap();
        });
        assert_eq!(drained, branch_graph_state(&conn));
        drained
    }

    // 0.34.0's membership writes.
    fn legacy_leave(conn: &Connection, branch: &str, symbol_id: &str) {
        conn.execute(
            "DELETE FROM branch_symbols WHERE branch = ? AND symbol_id IN (?)",
            params![branch, symbol_id],
        )
        .unwrap();
    }

    fn legacy_join(conn: &Connection, branch: &str, symbol_id: &str) {
        conn.execute(
            "INSERT OR IGNORE INTO branch_symbols (branch, symbol_id) VALUES (?, ?)",
            params![branch, symbol_id],
        )
        .unwrap();
    }

    fn reads(state: &BranchGraphState) -> Vec<(&str, Vec<Option<&str>>)> {
        state
            .2
            .iter()
            .map(|(branch, targets)| {
                (
                    branch.as_str(),
                    targets.iter().map(|t| t.as_deref()).collect(),
                )
            })
            .collect()
    }

    #[test]
    fn refresh_drops_rows_of_a_caller_a_0_34_writer_dropped_until_it_rejoins() {
        // 0.34.0 drops the caller from `a`, gd.4 refreshes `main`, then 0.34.0
        // restores the caller: `a` reads the shared target, not its old overlay.
        let state = assert_refresh_matches_all_branch_sweep(|conn, refresh| {
            legacy_leave(conn, "a", "caller");
            refresh(conn);
            legacy_join(conn, "a", "caller");
        });
        assert_eq!(
            reads(&state),
            vec![
                ("a", vec![Some("target_b")]),
                ("b", vec![Some("target_b")]),
                ("d", vec![Some("target_b")]),
                ("e", vec![Some("target_c")]),
            ]
        );
        assert_eq!(
            state.0,
            vec![overlay("b", "target_b"), overlay("e", "target_c")]
        );
    }

    #[test]
    fn refresh_keeps_rows_of_a_caller_restored_in_the_same_write() {
        let state = assert_refresh_matches_all_branch_sweep(|conn, refresh| {
            legacy_leave(conn, "a", "caller");
            legacy_join(conn, "a", "caller");
            refresh(conn);
        });
        assert_eq!(reads(&state)[0], ("a", vec![Some("target_a")]));
        assert_eq!(state.0.len(), 3);
    }

    #[test]
    fn refresh_drops_rows_of_an_edge_a_0_34_writer_deleted_before_it_returns() {
        let state = assert_refresh_matches_all_branch_sweep(|conn, refresh| {
            conn.execute("DELETE FROM call_edges WHERE id = 'edge'", [])
                .unwrap();
            refresh(conn);
            legacy_0_34_write(
                conn,
                &call_graph_edge("edge", "caller", "helper", Some("target_c")),
            );
        });
        assert!(state.0.is_empty());
        assert!(state.1.is_empty());
        for (_, targets) in reads(&state) {
            assert_eq!(targets, vec![Some("target_c")]);
        }
    }

    #[test]
    fn refresh_keeps_rows_across_an_uninterrupted_0_34_delete_and_reinsert() {
        let state = assert_refresh_matches_all_branch_sweep(|conn, refresh| {
            conn.execute("DELETE FROM call_edges WHERE id = 'edge'", [])
                .unwrap();
            legacy_0_34_write(
                conn,
                &call_graph_edge("edge", "caller", "helper", Some("target_c")),
            );
            refresh(conn);
        });
        assert_eq!(
            state.0,
            vec![
                overlay("a", "target_a"),
                overlay("b", "target_b"),
                overlay("e", "target_c")
            ]
        );
        assert_eq!(state.1, vec![pair("a", "edge"), pair("b", "edge")]);
    }

    #[test]
    fn refresh_drops_rows_of_a_caller_that_left_every_branch_before_it_returns() {
        let state = assert_refresh_matches_all_branch_sweep(|conn, refresh| {
            for branch in ["a", "b", "d", "e"] {
                legacy_leave(conn, branch, "caller");
            }
            conn.execute(
                "DELETE FROM call_edges WHERE from_symbol_id NOT IN (SELECT DISTINCT symbol_id FROM branch_symbols)",
                [],
            )
            .unwrap();
            refresh(conn);
            for branch in ["a", "b"] {
                legacy_join(conn, branch, "caller");
            }
            upsert_symbols_batch(conn, &[call_graph_symbol("caller", "caller", "typescript")])
                .unwrap();
            legacy_0_34_write(
                conn,
                &call_graph_edge("edge", "caller", "helper", Some("target_a")),
            );
        });
        assert!(state.0.is_empty());
        assert_eq!(reads(&state)[0], ("a", vec![Some("target_a")]));
        assert_eq!(reads(&state)[1], ("b", vec![Some("target_a")]));
    }

    #[test]
    fn refresh_matches_the_sweep_after_a_0_34_symbol_rewrite() {
        // 0.34.0 rewrites symbols with `INSERT OR REPLACE`; its edges follow later.
        assert_refresh_matches_all_branch_sweep(|conn, refresh| {
            conn.execute(
                "INSERT OR REPLACE INTO symbols (id, file_path, name, kind, start_line, start_col, end_line, end_col, language) \
                 SELECT id, file_path, name, kind, start_line, start_col, end_line, end_col, language FROM symbols WHERE id = 'caller'",
                [],
            )
            .unwrap();
            refresh(conn);
            legacy_0_34_write(
                conn,
                &call_graph_edge("edge", "caller", "helper", Some("target_c")),
            );
        });
    }

    #[test]
    fn reopening_after_a_marker_3_writer_restores_marker_4_and_keeps_the_queue() {
        let temp_dir = TempDir::new().unwrap();
        let db_path = temp_dir.path().join("marker3.db");
        {
            let mut conn = init_db(&db_path).unwrap();
            seed_shared_target_b(&mut conn);
            legacy_leave(&conn, "a", "caller");
            // gd.3 sees marker 4 as foreign, reinstalls its trigger and writes 3.
            set_metadata(&conn, "branch_call_edges_version", "3").unwrap();
        }

        let conn = init_db(&db_path).unwrap();
        assert_eq!(
            get_metadata(&conn, "branch_call_edges_version")
                .unwrap()
                .as_deref(),
            Some("4")
        );
        assert_eq!(pending_gc_keys(&conn), vec![pair("a", "edge")]);
        legacy_leave(&conn, "b", "caller");
        assert_eq!(
            pending_gc_keys(&conn),
            vec![pair("a", "edge"), pair("b", "edge")]
        );
        gc_orphan_symbols(&conn).unwrap();
        assert!(pending_gc_keys(&conn).is_empty());
        assert_eq!(overlay_rows(&conn), vec![overlay("e", "target_c")]);
    }

    #[test]
    fn installing_the_queue_leaves_its_sweep_of_rows_orphaned_before_it_to_the_first_drain() {
        let temp_dir = TempDir::new().unwrap();
        let db_path = temp_dir.path().join("marker3-legacy.db");
        {
            let mut conn = init_db(&db_path).unwrap();
            seed_shared_target_b(&mut conn);
            conn.execute_batch(
                "DROP TRIGGER branch_call_edges_edge_deleted; \
                 DROP TRIGGER branch_call_edges_member_deleted; \
                 DROP TABLE branch_call_edges_pending_gc;",
            )
            .unwrap();
            set_metadata(&conn, "branch_call_edges_version", "3").unwrap();
            // 0.34.0 drops the caller from `a` while the store has no queue.
            legacy_leave(&conn, "a", "caller");
        }

        let conn = init_db(&db_path).unwrap();
        assert_eq!(
            get_metadata(&conn, "branch_call_edges_version")
                .unwrap()
                .as_deref(),
            Some("4")
        );
        let unswept = overlay_rows(&conn);
        assert_eq!(
            get_metadata(&conn, BRANCH_CALL_EDGES_SWEEP_PENDING_KEY)
                .unwrap()
                .as_deref(),
            Some("1")
        );
        refresh_main_gcs(&conn);
        assert_eq!(
            get_metadata(&conn, BRANCH_CALL_EDGES_SWEEP_PENDING_KEY).unwrap(),
            None
        );
        assert_ne!(overlay_rows(&conn), unswept);
        legacy_join(&conn, "a", "caller");
        assert_eq!(
            callee_target(&conn, "caller", "a").as_deref(),
            Some("target_b")
        );
        assert_eq!(
            overlay_rows(&conn),
            vec![overlay("b", "target_b"), overlay("e", "target_c")]
        );
    }

    #[test]
    fn scoped_unreachable_deletes_search_one_branch() {
        let (_temp_dir, conn) = setup_test_db();
        for table in ["branch_call_edges", "branch_call_edges_stale"] {
            let sql = unreachable_branch_call_edges_sql(table, UnreachableScope::Branch);
            let plan = query_plan(&conn, &sql, &["main"]);
            assert!(
                plan.iter()
                    .any(|row| row.starts_with(&format!("SEARCH {table} USING"))
                        && row.contains("(branch=?)")),
                "{table}: {plan:?}"
            );
            assert!(
                !plan
                    .iter()
                    .any(|row| row.starts_with(&format!("SCAN {table}"))),
                "{table}: {plan:?}"
            );
        }
    }

    #[test]
    fn pending_unreachable_deletes_read_only_queued_rows() {
        let (_temp_dir, conn) = setup_test_db();
        for table in ["branch_call_edges", "branch_call_edges_stale"] {
            let sql = unreachable_branch_call_edges_sql(table, UnreachableScope::Pending);
            let plan = query_plan(&conn, &sql, &[]);
            assert!(
                plan.iter().any(|row| row.starts_with("SCAN q")),
                "{table}: {plan:?}"
            );
            assert!(
                plan.iter().any(|row| row.starts_with("SEARCH o USING")
                    && row.contains("(branch=? AND edge_id=?)")),
                "{table}: {plan:?}"
            );
            assert!(
                !plan
                    .iter()
                    .any(|row| row.starts_with(&format!("SCAN {table}"))),
                "{table}: {plan:?}"
            );
        }
    }

    fn query_plan(conn: &Connection, sql: &str, params: &[&str]) -> Vec<String> {
        let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
        stmt.query_map(rusqlite::params_from_iter(params), |row| {
            row.get::<_, String>(3)
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
    }
}
