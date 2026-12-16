//! Query plans, cost and timings of branch-symbol cleanup on generated stores.
//!
//! `cleanup_scaling_report` is ignored by default. Run it with
//! `cargo test --release --lib cleanup_scaling_report -- --ignored --nocapture`.
//! `CLEANUP_SCALING_SYMBOLS` (comma-separated symbol counts) sets the store
//! sizes, `CLEANUP_SCALING_LEAVING` how many symbols leave a branch,
//! `CLEANUP_SCALING_FULL_CLEAR_MAX` the largest size at which a whole branch is
//! emptied, `CLEANUP_SCALING_TRIGGER=gd12` measures with the trigger that
//! 0.38.2-gd.12 and earlier installed, and `CLEANUP_SCALING_ONLY=steps` prints
//! the VM step counts without the timed runs.

use super::*;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tempfile::TempDir;

/// `branch_call_edges_member_deleted` as 0.38.2-gd.12 and earlier stored it.
const GD12_MEMBER_DELETED_TRIGGER_SQL: &str = r#"CREATE TRIGGER branch_call_edges_member_deleted
            AFTER DELETE ON branch_symbols
            BEGIN
                INSERT OR IGNORE INTO branch_call_edges_pending_gc (branch, edge_id)
                SELECT bce.branch, bce.edge_id
                FROM call_edges ce
                JOIN branch_call_edges bce ON bce.branch = OLD.branch AND bce.edge_id = ce.id
                WHERE ce.from_symbol_id = OLD.symbol_id;
                INSERT OR IGNORE INTO branch_call_edges_pending_gc (branch, edge_id)
                SELECT st.branch, st.edge_id
                FROM call_edges ce
                JOIN branch_call_edges_stale st ON st.branch = OLD.branch AND st.edge_id = ce.id
                WHERE ce.from_symbol_id = OLD.symbol_id;
            END"#;

fn install_gd12_member_deleted_trigger(conn: &Connection) {
    conn.execute_batch(&format!(
        "DROP TRIGGER branch_call_edges_member_deleted; {GD12_MEMBER_DELETED_TRIGGER_SQL};"
    ))
    .unwrap();
}

fn member_deleted_trigger_sql(conn: &Connection) -> String {
    conn.query_row(
        "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'branch_call_edges_member_deleted'",
        [],
        |row| row.get(0),
    )
    .unwrap()
}

pub(super) const EDGES_PER_SYMBOL: usize = 3;
pub(super) const BRANCHES: [&str; 4] = ["b0", "b1", "b2", "b3"];
const LEAVING_BRANCH: &str = "b1";

pub(super) fn symbol_id(n: usize) -> String {
    // Scattered like the content hashes real ids are.
    format!("{:016x}", (n as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15))
}

/// A store of `symbols` symbols with three call edges each, every symbol in
/// every branch, and an edge target per branch and edge, as branch writers
/// leave it. One edge in fifty carries a stale mark per branch.
pub(super) fn seed_store(db_path: &Path, symbols: usize) {
    let mut conn = init_db(db_path).unwrap();
    // The generator's own cache; the measured connections keep the default.
    conn.execute_batch("PRAGMA cache_size = -262144;").unwrap();
    let tx = conn.transaction().unwrap();
    {
        let mut symbol = tx
            .prepare(
                "INSERT INTO symbols (id, file_path, name, kind, start_line, start_col, end_line, end_col, language)
                 VALUES (?1, ?2, ?3, 'function', 1, 0, 5, 0, 'typescript')",
            )
            .unwrap();
        let mut edge = tx
            .prepare(
                "INSERT INTO call_edges (id, from_symbol_id, target_name, to_symbol_id, call_type, confidence, line, col, is_resolved)
                 VALUES (?1, ?2, ?3, ?4, 'Call', 'Direct', 3, 0, 1)",
            )
            .unwrap();
        let mut member = tx
            .prepare("INSERT INTO branch_symbols (branch, symbol_id) VALUES (?1, ?2)")
            .unwrap();
        let mut target = tx
            .prepare(
                "INSERT INTO branch_call_edges (branch, edge_id, to_symbol_id, is_resolved) VALUES (?1, ?2, ?3, 1)",
            )
            .unwrap();
        let mut stale = tx
            .prepare("INSERT INTO branch_call_edges_stale (branch, edge_id) VALUES (?1, ?2)")
            .unwrap();
        for n in 0..symbols {
            let id = symbol_id(n);
            symbol
                .execute(params![id, file_path(n), format!("fn{n}")])
                .unwrap();
            for branch in BRANCHES {
                member.execute(params![branch, id]).unwrap();
            }
            for call in 0..EDGES_PER_SYMBOL {
                let edge_id = format!("{id}:{call}");
                let callee = symbol_id((n * 7 + call + 1) % symbols);
                edge.execute(params![edge_id, id, format!("fn{call}"), callee])
                    .unwrap();
                for branch in BRANCHES {
                    target.execute(params![branch, edge_id, callee]).unwrap();
                    if (n * EDGES_PER_SYMBOL + call).is_multiple_of(50) {
                        stale.execute(params![branch, edge_id]).unwrap();
                    }
                }
            }
        }
    }
    tx.commit().unwrap();
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
        .unwrap();
}

pub(super) fn file_path(n: usize) -> String {
    format!("src/file{}.ts", n / 20)
}

/// Every `step`th symbol id, `count` of them.
pub(super) fn spread_symbol_ids(symbols: usize, count: usize) -> Vec<String> {
    let step = (symbols / count).max(1);
    (0..count).map(|i| symbol_id(i * step)).collect()
}

fn open_copy(seed: &Path, dir: &TempDir, name: &str, gd12: bool) -> (PathBuf, Connection) {
    let path = dir.path().join(name);
    std::fs::copy(seed, &path).unwrap();
    let conn = init_db(&path).unwrap();
    if gd12 {
        install_gd12_member_deleted_trigger(&conn);
    }
    (path, conn)
}

pub(super) fn query_plan(conn: &Connection, sql: &str) -> Vec<String> {
    let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(3))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    rows
}

/// The statements of a trigger's body, as the store holds them, with the
/// deleted or inserted row's columns bound to literals.
pub(super) fn trigger_statements(conn: &Connection, trigger: &str) -> Vec<String> {
    let sql: String = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?1",
            params![trigger],
            |row| row.get(0),
        )
        .unwrap();
    let body = sql
        .split_once("BEGIN")
        .unwrap()
        .1
        .rsplit_once("END")
        .unwrap()
        .0;
    body.split(';')
        .map(str::trim)
        .filter(|statement| !statement.is_empty())
        .map(|statement| {
            let mut bound = statement.to_string();
            for column in ["branch", "symbol_id", "id", "to_symbol_id", "is_resolved"] {
                bound = bound
                    .replace(&format!("OLD.{column}"), "'x'")
                    .replace(&format!("NEW.{column}"), "'x'");
            }
            bound
        })
        .collect()
}

fn count(conn: &Connection, table: &str) -> i64 {
    conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
        row.get(0)
    })
    .unwrap()
}

fn timed<T>(operation: impl FnOnce() -> T) -> (Duration, T) {
    let start = Instant::now();
    let result = operation();
    (start.elapsed(), result)
}

fn in_write_transaction<T>(conn: &Connection, operation: impl FnOnce() -> T) -> (Duration, T) {
    conn.execute_batch("BEGIN IMMEDIATE;").unwrap();
    let (elapsed, result) = timed(operation);
    let (commit, ()) = timed(|| conn.execute_batch("COMMIT;").unwrap());
    (elapsed + commit, result)
}

fn placeholders(count: usize) -> String {
    std::iter::repeat_n("?", count)
        .collect::<Vec<_>>()
        .join(", ")
}

/// What 0.34.0 runs when symbols leave a branch: no overlay cleanup first.
fn legacy_leave(conn: &Connection, branch: &str, ids: &[String]) -> usize {
    let mut total = 0;
    for chunk in ids.chunks(900) {
        let sql = format!(
            "DELETE FROM branch_symbols WHERE branch = ? AND symbol_id IN ({})",
            placeholders(chunk.len())
        );
        total += conn
            .execute(
                &sql,
                rusqlite::params_from_iter(
                    std::iter::once(branch).chain(chunk.iter().map(String::as_str)),
                ),
            )
            .unwrap();
    }
    total
}

fn print_plans(conn: &Connection) {
    for trigger in [
        "branch_call_edges_member_deleted",
        "branch_call_edges_edge_deleted",
        "branch_call_edges_legacy_write",
    ] {
        for (index, statement) in trigger_statements(conn, trigger).iter().enumerate() {
            println!("PLAN trigger {trigger}, statement {}", index + 1);
            for line in query_plan(conn, statement) {
                println!("    {line}");
            }
        }
    }
    let statements = [
        (
            "FK cascade (via DELETE FROM symbols)",
            String::from("DELETE FROM symbols WHERE file_path = 'x'"),
        ),
        (
            "delete_branch_symbols_for_branch overlay delete",
            String::from(
                "DELETE FROM branch_call_edges WHERE branch = 'b1' AND edge_id IN (SELECT id FROM call_edges WHERE from_symbol_id IN ('x', 'y'))",
            ),
        ),
        (
            "delete_branch_symbols_for_branch stale delete",
            String::from(
                "DELETE FROM branch_call_edges_stale WHERE branch = 'b1' AND edge_id IN (SELECT id FROM call_edges WHERE from_symbol_id IN ('x', 'y'))",
            ),
        ),
        (
            "delete_branch_symbols_by_symbol_ids overlay delete",
            String::from(
                "DELETE FROM branch_call_edges WHERE edge_id IN (SELECT id FROM call_edges WHERE from_symbol_id IN ('x', 'y'))",
            ),
        ),
        (
            "delete_call_edges_by_file overlay delete",
            String::from(
                "DELETE FROM branch_call_edges WHERE edge_id IN (SELECT ce.id FROM call_edges ce INNER JOIN symbols s ON s.id = ce.from_symbol_id WHERE s.file_path = 'x')",
            ),
        ),
        (
            "delete_call_edges_by_file edge delete",
            String::from(
                "DELETE FROM call_edges WHERE from_symbol_id IN (SELECT id FROM symbols WHERE file_path = 'x')",
            ),
        ),
        (
            "gc_orphan_symbols overlay delete",
            format!(
                "DELETE FROM branch_call_edges WHERE edge_id IN (SELECT call_edges.id FROM call_edges WHERE {CALL_EDGE_CALLER_IN_NO_BRANCH})"
            ),
        ),
        (
            "gc_orphan_symbols edge delete",
            format!("DELETE FROM call_edges WHERE {CALL_EDGE_CALLER_IN_NO_BRANCH}"),
        ),
        (
            "gc_orphan_symbols symbol delete",
            String::from(
                "DELETE FROM symbols WHERE NOT EXISTS (SELECT 1 FROM branch_symbols bs WHERE bs.symbol_id = symbols.id) AND (symbols.id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM branch_symbols))",
            ),
        ),
        (
            "gc_pending_branch_call_edges overlay delete",
            unreachable_branch_call_edges_sql("branch_call_edges", UnreachableScope::Pending),
        ),
        (
            "gc_unreachable_branch_call_edges (one branch)",
            unreachable_branch_call_edges_sql("branch_call_edges", UnreachableScope::Branch)
                .replace("?1", "'b1'"),
        ),
        (
            "copy_branch_call_edge_targets overlay delete",
            String::from(
                "DELETE FROM branch_call_edges WHERE branch = 'b1' AND edge_id IN (SELECT ce.id FROM call_edges ce INNER JOIN branch_symbols bs ON bs.branch = 'b0' AND bs.symbol_id = ce.from_symbol_id)",
            ),
        ),
        (
            "delete_branch_catalogs overlay delete",
            String::from("DELETE FROM branch_call_edges WHERE branch = 'b1'"),
        ),
        (
            "clear_branch_symbols",
            String::from("DELETE FROM branch_symbols WHERE branch = 'b1'"),
        ),
    ];
    for (label, sql) in statements {
        println!("PLAN {label}");
        for line in query_plan(conn, &sql) {
            println!("    {line}");
        }
    }
}

fn env_list(name: &str, default: &[usize]) -> Vec<usize> {
    match std::env::var(name) {
        Ok(value) => value
            .split(',')
            .map(|part| part.trim().parse().unwrap())
            .collect(),
        Err(_) => default.to_vec(),
    }
}

#[test]
#[ignore = "scaling report; run with --ignored --nocapture"]
fn cleanup_scaling_report() {
    let sizes = env_list("CLEANUP_SCALING_SYMBOLS", &[5_000, 20_000, 80_000]);
    let full_clear_max = env_list("CLEANUP_SCALING_FULL_CLEAR_MAX", &[5_000])[0];
    let leaving = env_list("CLEANUP_SCALING_LEAVING", &[500])[0];
    let steps_only = std::env::var("CLEANUP_SCALING_ONLY").as_deref() == Ok("steps");
    let gd12 = std::env::var("CLEANUP_SCALING_TRIGGER").as_deref() == Ok("gd12");
    println!(
        "SQLite {} (bundled), {} trigger, {} branches, {EDGES_PER_SYMBOL} edges per symbol, {leaving} symbols leave {LEAVING_BRANCH}",
        rusqlite::version(),
        if gd12 { "0.38.2-gd.12" } else { "current" },
        BRANCHES.len()
    );

    for (index, symbols) in sizes.iter().copied().enumerate() {
        let dir = TempDir::new().unwrap();
        let seed = dir.path().join("seed.db");
        let (seed_time, ()) = timed(|| seed_store(&seed, symbols));
        let ids = spread_symbol_ids(symbols, leaving);
        {
            let conn = init_db(&seed).unwrap();
            if gd12 {
                install_gd12_member_deleted_trigger(&conn);
            }
            println!(
                "\n== {symbols} symbols, {} call_edges, {} branch_symbols, {} branch_call_edges, {} stale (seeded in {seed_time:.2?})",
                count(&conn, "call_edges"),
                count(&conn, "branch_symbols"),
                count(&conn, "branch_call_edges"),
                count(&conn, "branch_call_edges_stale"),
            );
            if index == 0 {
                print_plans(&conn);
            }
        }
        let report = |label: &str, elapsed: Duration, detail: String| {
            println!("TIME {symbols:>7} symbols  {label:<58} {elapsed:>12.3?}  {detail}");
        };

        {
            let (_path, conn) = open_copy(&seed, &dir, "steps.db", gd12);
            let steps = member_delete_steps(&conn, &ids[..20]);
            println!(
                "STEPS {symbols:>6} symbols  one branch_symbols row delete with its trigger: {} VM steps",
                steps / 20
            );
        }
        for (label, overlay_first) in [
            ("overlay rows dropped first", true),
            ("overlay rows present", false),
        ] {
            if !overlay_first && symbols > full_clear_max {
                continue;
            }
            let (_path, conn) = open_copy(&seed, &dir, "branch-steps.db", gd12);
            if overlay_first {
                conn.execute_batch(
                    "DELETE FROM branch_call_edges WHERE branch = 'b1';
                     DELETE FROM branch_call_edges_stale WHERE branch = 'b1';",
                )
                .unwrap();
            }
            let mut stmt = conn
                .prepare("DELETE FROM branch_symbols WHERE branch = 'b1'")
                .unwrap();
            let (elapsed, removed) = in_write_transaction(&conn, || stmt.execute([]).unwrap());
            println!(
                "STEPS {symbols:>6} symbols  whole-branch branch_symbols delete, {label}: {} VM steps per row ({elapsed:.3?})",
                i64::from(stmt.get_status(rusqlite::StatementStatus::VmStep)) / removed as i64
            );
        }
        if steps_only {
            continue;
        }
        {
            let (_path, conn) = open_copy(&seed, &dir, "explicit-branch.db", gd12);
            let (elapsed, removed) = in_write_transaction(&conn, || {
                delete_branch_symbols_for_branch(&conn, LEAVING_BRANCH, &ids).unwrap()
            });
            report(
                "delete_branch_symbols_for_branch",
                elapsed,
                format!(
                    "removed {removed}, queued {}",
                    count(&conn, "branch_call_edges_pending_gc")
                ),
            );
        }
        {
            let (_path, conn) = open_copy(&seed, &dir, "explicit-all.db", gd12);
            let (elapsed, removed) = in_write_transaction(&conn, || {
                delete_branch_symbols_by_symbol_ids(&conn, &ids).unwrap()
            });
            report(
                "delete_branch_symbols_by_symbol_ids",
                elapsed,
                format!(
                    "removed {removed}, queued {}",
                    count(&conn, "branch_call_edges_pending_gc")
                ),
            );
            let (elapsed, removed) =
                in_write_transaction(&conn, || gc_orphan_symbols(&conn).unwrap());
            report(
                "  then gc_orphan_symbols",
                elapsed,
                format!("removed {removed} symbols"),
            );
        }
        {
            let (_path, conn) = open_copy(&seed, &dir, "legacy.db", gd12);
            let (elapsed, removed) =
                in_write_transaction(&conn, || legacy_leave(&conn, LEAVING_BRANCH, &ids));
            let queued = count(&conn, "branch_call_edges_pending_gc");
            report(
                "0.34.0-style branch_symbols delete (no overlay cleanup)",
                elapsed,
                format!("removed {removed}, queued {queued}"),
            );
            let (elapsed, removed) =
                in_write_transaction(&conn, || gc_pending_branch_call_edges(&conn).unwrap());
            report(
                "  then gc_pending_branch_call_edges",
                elapsed,
                format!("removed {removed} overlay rows"),
            );
        }
        {
            let (_path, conn) = open_copy(&seed, &dir, "files.db", gd12);
            let files: Vec<String> = (0..25).map(|i| file_path(i * 20)).collect();
            let (elapsed, removed) = in_write_transaction(&conn, || {
                let mut removed = 0;
                for file in &files {
                    removed += delete_call_edges_by_file(&conn, file).unwrap();
                    delete_symbols_by_file(&conn, file).unwrap();
                }
                removed
            });
            report(
                "delete_call_edges_by_file + delete_symbols_by_file x25",
                elapsed,
                format!("removed {removed} edges"),
            );
        }
        {
            let (_path, conn) = open_copy(&seed, &dir, "prune.db", gd12);
            let (elapsed, result) = in_write_transaction(&conn, || {
                delete_branch_catalogs(&conn, &[String::from(LEAVING_BRANCH)], &[]).unwrap()
            });
            report(
                "delete_branch_catalogs (one branch)",
                elapsed,
                format!(
                    "removed {} members, {} overlay rows",
                    result.branches[0].branch_symbols, result.branches[0].branch_call_edges
                ),
            );
        }
        {
            let (_path, conn) = open_copy(&seed, &dir, "clear-all.db", gd12);
            let (elapsed, ()) =
                in_write_transaction(&conn, || clear_all_indexed_data(&conn).unwrap());
            report(
                "clear_all_indexed_data",
                elapsed,
                format!("{} symbols left", count(&conn, "symbols")),
            );
        }
        if symbols <= full_clear_max {
            let (_path, conn) = open_copy(&seed, &dir, "clear.db", gd12);
            let (elapsed, removed) = in_write_transaction(&conn, || {
                clear_branch_symbols(&conn, LEAVING_BRANCH).unwrap()
            });
            let queued = count(&conn, "branch_call_edges_pending_gc");
            report(
                "clear_branch_symbols (whole branch)",
                elapsed,
                format!("removed {removed}, queued {queued}"),
            );
            let (elapsed, removed) = in_write_transaction(&conn, || {
                gc_unreachable_branch_call_edges(&conn, Some(LEAVING_BRANCH)).unwrap()
            });
            report(
                "  then gc_unreachable_branch_call_edges (branch)",
                elapsed,
                format!("removed {removed} overlay rows"),
            );
        } else {
            println!(
                "TIME {symbols:>7} symbols  clear_branch_symbols (whole branch) skipped above {full_clear_max} symbols"
            );
        }
    }
}

fn pending(conn: &Connection) -> Vec<(String, String)> {
    let mut stmt = conn
        .prepare(
            "SELECT branch, edge_id FROM branch_call_edges_pending_gc ORDER BY branch, edge_id",
        )
        .unwrap();
    let rows = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    rows
}

fn seeded(symbols: usize) -> (TempDir, Connection) {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store.db");
    seed_store(&path, symbols);
    let conn = init_db(&path).unwrap();
    (dir, conn)
}

/// VM steps SQLite spends removing `ids` from the branch one at a time,
/// including the member-deleted trigger's.
fn member_delete_steps(conn: &Connection, ids: &[String]) -> i64 {
    let mut stmt = conn
        .prepare("DELETE FROM branch_symbols WHERE branch = ?1 AND symbol_id = ?2")
        .unwrap();
    let mut steps = 0;
    for id in ids {
        assert_eq!(stmt.execute(params![LEAVING_BRANCH, id]).unwrap(), 1);
        steps += i64::from(stmt.get_status(rusqlite::StatementStatus::VmStep));
        stmt.reset_status(rusqlite::StatementStatus::VmStep);
    }
    steps
}

#[test]
fn member_deleted_trigger_reads_the_deleted_symbols_edges_then_their_overlay_rows() {
    let (_dir, conn) = seeded(40);

    let plans: Vec<Vec<String>> = trigger_statements(&conn, "branch_call_edges_member_deleted")
        .iter()
        .map(|statement| query_plan(&conn, statement))
        .collect();

    assert_eq!(
        plans,
        vec![
            vec![
                String::from("SEARCH ce USING INDEX idx_call_edges_from (from_symbol_id=?)"),
                String::from(
                    "SEARCH bce USING COVERING INDEX sqlite_autoindex_branch_call_edges_1 (branch=? AND edge_id=?)"
                ),
            ],
            vec![
                String::from("SEARCH ce USING INDEX idx_call_edges_from (from_symbol_id=?)"),
                String::from(
                    "SEARCH st USING COVERING INDEX sqlite_autoindex_branch_call_edges_stale_1 (branch=? AND edge_id=?)"
                ),
            ],
        ]
    );

    // Table statistics must not bring the branch-wide read back.
    conn.execute_batch("ANALYZE;").unwrap();
    let analyzed: Vec<Vec<String>> = trigger_statements(&conn, "branch_call_edges_member_deleted")
        .iter()
        .map(|statement| query_plan(&conn, statement))
        .collect();
    assert_eq!(analyzed, plans);
}

#[test]
fn removing_symbols_from_a_branch_costs_the_same_in_a_store_four_times_the_size() {
    let leaving = 20;
    let cost = |symbols: usize, gd12: bool| {
        let (_dir, conn) = seeded(symbols);
        if gd12 {
            install_gd12_member_deleted_trigger(&conn);
        }
        let ids = spread_symbol_ids(symbols, leaving);
        let steps = member_delete_steps(&conn, &ids);
        assert_eq!(pending(&conn).len(), leaving * EDGES_PER_SYMBOL);
        steps
    };

    let (small, large) = (cost(300, false), cost(1_200, false));
    assert!(
        large <= small + small / 10,
        "{small} steps in the small store, {large} in the large one"
    );

    // The trigger this replaces reads the branch's whole overlay per symbol.
    let (gd12_small, gd12_large) = (cost(300, true), cost(1_200, true));
    assert!(
        gd12_large > gd12_small * 3,
        "{gd12_small} then {gd12_large}"
    );
    assert!(gd12_small > small * 20, "{gd12_small} against {small}");
}

#[test]
fn explicit_deletes_drop_their_overlay_rows_and_queue_nothing() {
    let symbols = 300;
    let (_dir, conn) = seeded(symbols);
    let ids = spread_symbol_ids(symbols, 20);

    assert_eq!(
        delete_branch_symbols_for_branch(&conn, LEAVING_BRANCH, &ids).unwrap(),
        20
    );
    assert_eq!(
        count(&conn, "branch_call_edges"),
        ((symbols * BRANCHES.len() - 20) * EDGES_PER_SYMBOL) as i64
    );
    assert_eq!(
        delete_branch_symbols_by_symbol_ids(&conn, &ids).unwrap(),
        20 * (BRANCHES.len() - 1)
    );

    assert!(pending(&conn).is_empty());
    assert_eq!(
        count(&conn, "branch_symbols"),
        ((symbols - 20) * BRANCHES.len()) as i64
    );
    assert_eq!(
        count(&conn, "branch_call_edges"),
        ((symbols - 20) * EDGES_PER_SYMBOL * BRANCHES.len()) as i64
    );
}

/// The queue after each of a series of membership deletes on an irregular
/// store, under the member-deleted trigger the store holds.
fn queued_by_membership_deletes(gd12: bool) -> Vec<Vec<(String, String)>> {
    let symbols = 120;
    let (_dir, conn) = seeded(symbols);
    // b0 keeps stale marks only, b3 no overlay rows at all, b2 loses every
    // third target, and some edges and members are already gone.
    conn.execute_batch(
        "DELETE FROM branch_call_edges WHERE branch = 'b0';
         DELETE FROM branch_call_edges WHERE branch = 'b3';
         DELETE FROM branch_call_edges_stale WHERE branch = 'b3';
         DELETE FROM branch_call_edges WHERE branch = 'b2' AND rowid % 3 = 0;
         DELETE FROM call_edges WHERE rowid % 11 = 0;
         DELETE FROM branch_symbols WHERE branch = 'b1' AND rowid % 13 = 0;
         DELETE FROM branch_call_edges_pending_gc;",
    )
    .unwrap();
    if gd12 {
        install_gd12_member_deleted_trigger(&conn);
    }

    let some = spread_symbol_ids(symbols, 12);
    let list = some
        .iter()
        .map(|id| format!("'{id}'"))
        .collect::<Vec<_>>()
        .join(", ");
    let deletes = [
        format!("DELETE FROM branch_symbols WHERE branch = 'b1' AND symbol_id IN ({list})"),
        format!("DELETE FROM branch_symbols WHERE branch = 'b0' AND symbol_id IN ({list})"),
        format!("DELETE FROM branch_symbols WHERE branch = 'b3' AND symbol_id IN ({list})"),
        format!(
            "DELETE FROM branch_symbols WHERE symbol_id = '{}'",
            symbol_id(7)
        ),
        String::from("DELETE FROM branch_symbols WHERE branch = 'b2'"),
        String::from("DELETE FROM branch_symbols"),
    ];
    deletes
        .iter()
        .map(|delete| {
            conn.execute(delete, []).unwrap();
            pending(&conn)
        })
        .collect()
}

#[test]
fn member_deleted_trigger_queues_the_rows_the_earlier_trigger_queued() {
    let current = queued_by_membership_deletes(false);
    let gd12 = queued_by_membership_deletes(true);

    assert_eq!(current, gd12);
    let sizes: Vec<usize> = current.iter().map(Vec::len).collect();
    // Every delete but the one in the branch without overlay rows queues more.
    assert!(sizes[0] > 0, "{sizes:?}");
    assert!(sizes[1] > sizes[0], "{sizes:?}");
    assert_eq!(sizes[2], sizes[1], "{sizes:?}");
    assert!(sizes[3] > sizes[2], "{sizes:?}");
    assert!(sizes[4] > sizes[3], "{sizes:?}");
    assert!(sizes[5] > sizes[4], "{sizes:?}");
}

fn schema_cookie(conn: &Connection) -> i64 {
    conn.query_row("PRAGMA schema_version", [], |row| row.get(0))
        .unwrap()
}

#[test]
fn store_holding_the_earlier_member_deleted_trigger_gets_the_current_one_on_open() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store.db");
    seed_store(&path, 40);
    let rows = |conn: &Connection| {
        [
            "symbols",
            "call_edges",
            "branch_symbols",
            "branch_call_edges",
            "branch_call_edges_stale",
        ]
        .map(|table| count(conn, table))
    };
    let (before, queued) = {
        let conn = init_db(&path).unwrap();
        install_gd12_member_deleted_trigger(&conn);
        // A delete the earlier trigger queued and no GC has drained yet.
        conn.execute(
            "DELETE FROM branch_symbols WHERE branch = 'b1' AND symbol_id = ?1",
            params![symbol_id(3)],
        )
        .unwrap();
        assert_eq!(
            get_metadata(&conn, BRANCH_CALL_EDGES_MARKER_KEY)
                .unwrap()
                .as_deref(),
            Some("4")
        );
        (rows(&conn), pending(&conn))
    };
    assert_eq!(queued.len(), EDGES_PER_SYMBOL);

    let conn = init_db(&path).unwrap();
    assert_eq!(
        member_deleted_trigger_sql(&conn),
        BRANCH_CALL_EDGES_MEMBER_DELETED_TRIGGER_SQL
    );
    assert_eq!(
        get_metadata(&conn, BRANCH_CALL_EDGES_MARKER_KEY)
            .unwrap()
            .as_deref(),
        Some("4")
    );
    assert_eq!(rows(&conn), before);
    assert_eq!(pending(&conn), queued);
    assert_eq!(
        get_metadata(&conn, BRANCH_CALL_EDGES_SWEEP_PENDING_KEY).unwrap(),
        None
    );
    let cookie = schema_cookie(&conn);
    drop(conn);

    // Nothing is left to replace on the next open.
    let conn = init_db(&path).unwrap();
    assert_eq!(schema_cookie(&conn), cookie);
    conn.execute(
        "DELETE FROM branch_symbols WHERE branch = 'b2' AND symbol_id = ?1",
        params![symbol_id(5)],
    )
    .unwrap();
    assert_eq!(pending(&conn).len(), queued.len() + EDGES_PER_SYMBOL);
}

#[test]
fn new_store_holds_the_current_member_deleted_trigger() {
    let dir = TempDir::new().unwrap();
    let conn = init_db(&dir.path().join("new.db")).unwrap();
    assert_eq!(
        member_deleted_trigger_sql(&conn),
        BRANCH_CALL_EDGES_MEMBER_DELETED_TRIGGER_SQL
    );
}
