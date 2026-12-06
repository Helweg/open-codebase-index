use crate::markup::extract_markup_chunks;
use crate::types::Language;
use crate::{
    CodeChunk, FileInput, ModuleSyntaxData, ParsedFile, ParsedSymbol, TestContainerData,
    TestSyntaxData,
};
use anyhow::{anyhow, Context, Result};
use rayon::prelude::*;
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet, LinkedList};
use std::future::{poll_fn, Future};
use std::path::Path;
use std::pin::Pin;
use std::rc::Rc;
use std::sync::{LazyLock, Mutex};
use std::task::{Context as TaskContext, Poll, Waker};
#[cfg(debug_assertions)]
use std::time::Instant;
use tree_sitter::{Parser, Tree};

const MIN_CHUNK_SIZE: usize = 50;
const MAX_CHUNK_SIZE: usize = 2000;
const TARGET_CHUNK_SIZE: usize = 500;
const OVERLAP_LINES: usize = 3;
const SPLIT_WINDOW_LINES: usize = TARGET_CHUNK_SIZE / 40;
const SPLIT_STEP_LINES: usize = SPLIT_WINDOW_LINES - OVERLAP_LINES;

pub fn parse_file_internal(
    file_path: &str,
    content: &str,
    lines_per_chunk: usize,
) -> Result<Vec<CodeChunk>> {
    parse_file_chunks(file_path, content, lines_per_chunk, None)
}

type ChunkStart = (u32, u32);

struct FunctionWrapper {
    header_last_fragment: Option<usize>,
    fragments: std::ops::Range<usize>,
    opening_lines: (u32, u32),
    whole_input: bool,
    nested_expressions: std::ops::Range<usize>,
}

#[derive(Default)]
struct FunctionProvenance {
    wrappers: Vec<FunctionWrapper>,
    final_chunk_indices: Vec<usize>,
    require_complete_syntax: bool,
}

fn parse_function_wrapper_chunks(
    file_path: &str,
    content: &str,
    require_complete_syntax: bool,
) -> Result<(Vec<CodeChunk>, FunctionProvenance)> {
    let mut provenance = FunctionProvenance {
        require_complete_syntax,
        ..Default::default()
    };
    // Text fallback cannot emit wrappers.
    let chunks = parse_file_chunks(
        file_path,
        content,
        crate::DEFAULT_LINES_PER_CHUNK as usize,
        Some(&mut provenance),
    )?;
    Ok((chunks, provenance))
}

fn row_key(kind: &str, name: Option<&str>, start_line: u32, end_line: u32, hash: &str) -> String {
    format!(
        "{kind}:{start_line}:{end_line}:{hash}:{}",
        name.unwrap_or_default()
    )
}

fn emitted_row_key(chunk: &CodeChunk, line_offset: u32) -> String {
    row_key(
        &chunk.chunk_type,
        chunk.name.as_deref(),
        chunk.start_line + line_offset,
        chunk.end_line + line_offset,
        &crate::hasher::xxhash_content(&chunk.content),
    )
}

fn rules_out_continuation(start_line: u32, line_count: usize, line_aligned: bool) -> bool {
    // A continuation starts at least one stride into the file and extends
    // past the overlap. If it is merged, synthetic separators add lines.
    start_line <= SPLIT_STEP_LINES as u32
        || line_count <= OVERLAP_LINES
        || (line_aligned && line_count > SPLIT_WINDOW_LINES)
}

struct VerifiedFragment<'a> {
    chunk: &'a crate::IndexedFunctionChunk,
    source: &'a str,
    lines: Vec<&'a str>,
}

impl<'a> VerifiedFragment<'a> {
    fn new(chunk: &'a crate::IndexedFunctionChunk, source: &'a str) -> Option<Self> {
        let line_span = chunk.end_line.checked_sub(chunk.start_line)? as usize + 1;
        let lines: Vec<_> = source.split('\n').collect();
        (chunk.start_line > 0 && lines.len() >= line_span).then_some(Self {
            chunk,
            source,
            lines,
        })
    }

    fn line_span(&self) -> usize {
        (self.chunk.end_line - self.chunk.start_line) as usize + 1
    }

    fn from_indexed_text(chunk: &'a crate::IndexedFunctionChunk) -> Option<Self> {
        let matches = |source: &str| crate::hasher::xxhash_content(source) == chunk.hash;
        let source = if let Some(source) = chunk.source.as_deref() {
            matches(source).then_some(source)?
        } else {
            let text = chunk.embedding_text.as_deref()?;
            if matches(text) {
                text
            } else {
                // The contextualized format has a header and a blank line.
                // Neither a partial body nor a storage trailer can pass the hash.
                let (_, body) = text.split_once("\n\n")?;
                matches(body).then_some(body)?
            }
        };
        Self::new(chunk, source)
    }

    fn line_aligned(&self) -> bool {
        self.lines.len() == self.line_span()
    }

    fn is_followed_by_window(&self, next: &Self) -> bool {
        self.line_aligned()
            && next.line_aligned()
            && self.lines.len() == SPLIT_WINDOW_LINES
            && next.chunk.start_line.checked_sub(self.chunk.start_line)
                == Some(SPLIT_STEP_LINES as u32)
            && self.chunk.kind == next.chunk.kind
            && self.chunk.name == next.chunk.name
            && (OVERLAP_LINES + 1..=SPLIT_WINDOW_LINES).contains(&next.lines.len())
            && self.lines[SPLIT_STEP_LINES..] == next.lines[..OVERLAP_LINES]
    }

    fn merged_row_excludes_continuation(&self) -> bool {
        // A merged row has at least one other constituent (one line) plus
        // the synthetic separator (one extra line). Subtract both before
        // bounding the largest possible constituent.
        !self.line_aligned() && self.lines.len() <= OVERLAP_LINES + 2
    }

    fn has_indexed_opening(&self, siblings: &[&Self]) -> bool {
        rules_out_continuation(self.chunk.start_line, self.lines.len(), self.line_aligned())
            || self.merged_row_excludes_continuation()
            || siblings.iter().any(|preceding| {
                // An indexed sibling can contradict a column-zero start:
                // its tail would be part of the window's first full line.
                preceding.chunk.start_line < self.chunk.start_line
                    && preceding.lines.last().is_some_and(|tail| {
                        let tail = tail.trim_end_matches('\r');
                        !tail.is_empty() && !self.lines[0].contains(tail)
                    })
            })
    }
}

impl crate::IndexedFunctionChunk {
    fn key(&self) -> String {
        row_key(
            &self.kind,
            self.name.as_deref(),
            self.start_line,
            self.end_line,
            &self.hash,
        )
    }
}

impl FunctionWrapper {
    fn final_rows(&self, provenance: &FunctionProvenance) -> std::ops::RangeInclusive<usize> {
        provenance.final_chunk_indices[self.fragments.start]
            ..=provenance.final_chunk_indices[self.fragments.end - 1]
    }

    fn has_opening_inside_row(&self, first: &VerifiedFragment<'_>, line_offset: u32) -> bool {
        if self.header_last_fragment.is_none() {
            return false;
        }
        let (start, end) = self.opening_lines;
        // A later wrapper merged into the first row needs its own opening.
        start + line_offset == first.chunk.start_line
            || first.merged_row_excludes_continuation()
            || rules_out_continuation(start + line_offset, (end - start + 1) as usize, true)
    }
}

fn distinct_expression_key(
    export: &crate::IndexedFunctionChunk,
    expression: &crate::IndexedFunctionChunk,
) -> String {
    format!("{}\0{}", export.key(), expression.key())
}

fn same_span_named_expression(
    export: &crate::IndexedFunctionChunk,
    expression: &crate::IndexedFunctionChunk,
) -> bool {
    expression.kind == "function"
        && export.name.is_some()
        && export.name == expression.name
        && export.start_line == expression.start_line
        && export.end_line == expression.end_line
        && export.hash != expression.hash
}

fn prove_distinct_expressions<'a>(
    wrapper: &FunctionWrapper,
    proof: &FunctionProvenance,
    export: &crate::IndexedFunctionChunk,
    row_at: impl Fn(usize) -> Option<&'a crate::IndexedFunctionChunk>,
    distinct: &mut HashSet<String>,
) {
    if export.kind != "export_statement" || export.name.is_none() {
        return;
    }
    for fragment in wrapper.nested_expressions.clone() {
        if let Some(expression) = row_at(proof.final_chunk_indices[fragment]) {
            if same_span_named_expression(export, expression) {
                distinct.insert(distinct_expression_key(export, expression));
            }
        }
    }
}

fn matches_parser_input(witnesses: &[crate::IndexedFunctionWitness], source_hash: &str) -> bool {
    witnesses.iter().any(|witness| {
        let identity = crate::hasher::xxhash_content(&format!("{}{source_hash}", witness.prefix));
        witness.id.strip_prefix("sym_") == Some(identity.as_str())
    })
}

const MIB: usize = 1024 * 1024;
const SNAPSHOT_REPLAY_LIMITS: [usize; 3] = [256, 8 * MIB, 16 * MIB];
const QUERY_REPLAY_LIMITS: [usize; 3] = [1024, 32 * MIB, 64 * MIB];

// Scheduling quantum, not an additional proof limit.
const FIRST_PASS_REPLAY_LIMITS: [usize; 3] = [32, 512 * 1024, MIB];
const PENDING_REPLAY_BYTES: usize = 16 * MIB;

fn array_bytes<T>(values: &Vec<T>) -> usize {
    values.capacity() * std::mem::size_of::<T>()
}

fn table_bytes<T>(capacity: usize) -> usize {
    // Hashbrown has at most twice the usable capacity in buckets, plus its
    // trailing control group. Each bucket carries one control byte.
    if capacity == 0 {
        return 0;
    }
    (capacity * 2 + 16) * (std::mem::size_of::<T>() + 1)
}

fn string_bytes(value: &Option<String>) -> usize {
    value.as_ref().map_or(0, String::capacity)
}

fn code_chunk_bytes(pieces: &Vec<CodeChunk>) -> usize {
    array_bytes(pieces)
        + pieces
            .iter()
            .map(|piece| {
                piece.content.capacity()
                    + piece.chunk_type.capacity()
                    + piece.language.capacity()
                    + string_bytes(&piece.name)
            })
            .sum::<usize>()
}

fn layout_bytes((pieces, _): &MergedLayout) -> usize {
    code_chunk_bytes(pieces)
}

// Each suspended frame accounts for the heap buffers it owns across awaits.
// Borrowed buffers are counted by the frame that owns them.
struct ReplayFrame<'a> {
    total: &'a Cell<usize>,
    bytes: usize,
}

impl ReplayFrame<'_> {
    fn set(&mut self, bytes: usize) {
        self.total.set(self.total.get() - self.bytes + bytes);
        self.bytes = bytes;
    }
}

impl Drop for ReplayFrame<'_> {
    fn drop(&mut self) {
        self.set(0);
    }
}

#[derive(Default)]
struct PauseState {
    heap_bytes: Cell<usize>,
    remaining: Cell<[usize; 3]>,
}

struct PendingReservation {
    total: Rc<Cell<usize>>,
    bytes: usize,
}

impl Drop for PendingReservation {
    fn drop(&mut self) {
        self.total.set(self.total.get() - self.bytes);
    }
}

type ReplayFuture = Pin<Box<dyn Future<Output = Result<()>>>>;

struct PendingReplay {
    position: (u32, u32),
    replay: ReplayFuture,
    _input: Rc<PendingReservation>,
    _reservation: PendingReservation,
}

struct DeferredReplay {
    snapshot: u32,
    // A restart ticket holds no row, source, witness, cache, or async frame.
    remaining: [usize; 3],
}

struct FileReplay {
    proof: Rc<FileReplayProof>,
    // Scheduling ordinals and work counters only; no retained proof input.
    deferred: Vec<DeferredReplay>,
}

pub(crate) struct FunctionReplay {
    remaining: Rc<Cell<[usize; 3]>>,
    pending: LinkedList<PendingReplay>,
    pending_bytes: Rc<Cell<usize>>,
    pending_high_water: usize,
    files: Vec<FileReplay>,
}

impl Default for FunctionReplay {
    fn default() -> Self {
        Self {
            remaining: Rc::new(Cell::new(QUERY_REPLAY_LIMITS)),
            pending: LinkedList::new(),
            pending_bytes: Rc::default(),
            pending_high_water: 0,
            files: Vec::new(),
        }
    }
}

#[derive(Default)]
struct FileReplayProof {
    keys: RefCell<HashSet<String>>,
    distinct_expressions: RefCell<HashSet<String>>,
    exhausted: Cell<bool>,
}

struct SnapshotReplay<'a> {
    query: &'a Cell<[usize; 3]>,
    remaining: [usize; 3],
    first_pass: Option<[usize; 3]>,
    witnesses: &'a [crate::IndexedFunctionWitness],
    pause: &'a PauseState,
    authenticated_bytes: usize,
    authenticated: HashMap<String, bool>,
    exhausted: bool,
}

impl<'a> SnapshotReplay<'a> {
    fn frame(&self, bytes: usize) -> ReplayFrame<'a> {
        let total = &self.pause.heap_bytes;
        total.set(total.get() + bytes);
        ReplayFrame { total, bytes }
    }

    // Distinct whole inputs, bytes hashed, then bytes materialized/previewed.
    async fn charge(&mut self, cost: [usize; 3]) -> bool {
        let fits = |remaining: &[usize; 3]| (0..cost.len()).all(|i| remaining[i] >= cost[i]);
        let mut query = self.query.get();
        if self.exhausted || !fits(&self.remaining) || !fits(&query) {
            self.exhausted = true;
            return false;
        }
        if self.first_pass.is_some_and(|first_pass| !fits(&first_pass)) {
            self.first_pass = None;
            let pause = self.pause;
            let _memo = self.frame(
                self.authenticated_bytes
                    + table_bytes::<(String, bool)>(self.authenticated.capacity()),
            );
            pause.remaining.set(self.remaining);
            // End the quantum without charging or marking proof exhausted.
            // Polled once by queue, then once by finish. Resume at this
            // charge, preserving even an in-progress layout and its digest.
            let mut polled = false;
            poll_fn(|_| {
                if std::mem::replace(&mut polled, true) {
                    Poll::Ready(())
                } else {
                    Poll::Pending
                }
            })
            .await;
            // Other snapshots have since spent part of the shared allowance.
            query = self.query.get();
            if !fits(&query) {
                self.exhausted = true;
                return false;
            }
        }
        for (i, amount) in cost.into_iter().enumerate() {
            self.remaining[i] -= amount;
            query[i] -= amount;
            if let Some(first_pass) = &mut self.first_pass {
                first_pass[i] -= amount;
            }
        }
        self.query.set(query);
        true
    }

    async fn materialize(&mut self, bytes: usize) -> bool {
        self.charge([0, 0, bytes.max(1)]).await
    }

    async fn authenticates(&mut self, source: &str) -> bool {
        if let Some(&matches) = self.authenticated.get(source) {
            return matches;
        }
        if !self.charge([1, source.len(), 0]).await {
            return false;
        }
        let matches = matches_parser_input(self.witnesses, &crate::hasher::xxhash_content(source));
        let source = source.to_owned();
        self.authenticated_bytes += source.capacity();
        self.authenticated.insert(source, matches);
        matches
    }
}

struct WrapperReplay<'a, 'row> {
    file_path: &'a str,
    first: &'a VerifiedFragment<'row>,
    merged: bool,
    has_indexed_opening: bool,
    witnesses: &'a [crate::IndexedFunctionWitness],
}

impl WrapperReplay<'_, '_> {
    fn reemits(
        &self,
        source: &str,
        expected: &[String],
        line_offset: u32,
        exact_input: bool,
    ) -> Result<bool> {
        let (emitted, proof) = parse_function_wrapper_chunks(self.file_path, source, true)?;
        Ok(proof.wrappers.iter().any(|wrapper| {
            let rows = &emitted[wrapper.final_rows(&proof)];
            (exact_input
                || ((self.merged || wrapper.whole_input)
                    && wrapper.has_opening_inside_row(self.first, line_offset)))
                && rows.len() == expected.len()
                && rows
                    .iter()
                    .zip(expected)
                    .all(|(chunk, key)| emitted_row_key(chunk, line_offset) == *key)
        }))
    }

    async fn proves(
        &self,
        source: &str,
        expected: &[String],
        budget: &mut SnapshotReplay<'_>,
    ) -> Result<bool> {
        let line_offset = self.first.chunk.start_line - 1;
        if self.has_indexed_opening && self.reemits(source, expected, line_offset, false)? {
            return Ok(true);
        }
        if self.witnesses.is_empty() {
            return Ok(false);
        }
        let last_line = line_offset + source.bytes().filter(|&b| b == b'\n').count() as u32 + 1;
        if !self
            .witnesses
            .iter()
            .any(|w| w.start_line >= self.first.chunk.start_line && w.end_line <= last_line)
        {
            return Ok(false);
        }
        // Retained rows omit leading blank lines and the final delimiter.
        // Hypothesize only those bytes; a same-snapshot symbol must bind the
        // entire candidate before it can override ambiguous opening geometry.
        for separator in ["\n", "\r\n"] {
            let capacity = (line_offset as usize + 1)
                .saturating_mul(separator.len())
                .saturating_add(source.len());
            if !budget.materialize(capacity).await {
                return Ok(false);
            }
            let mut input = String::with_capacity(capacity);
            let _input = budget.frame(input.capacity());
            for _ in 0..line_offset {
                input.push_str(separator);
            }
            input.push_str(source);
            for suffix in ["", separator] {
                input.push_str(suffix);
                if budget.authenticates(&input).await && self.reemits(&input, expected, 0, true)? {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    async fn proves_windows(
        &self,
        source: &str,
        expected: &[String],
        budget: &mut SnapshotReplay<'_>,
    ) -> Result<bool> {
        if self.proves(source, expected, budget).await? {
            return Ok(true);
        }
        if budget.exhausted && !self.has_indexed_opening {
            return Ok(false);
        }
        // The splitter removes CRLF. Expanding LF separators restores the
        // original size threshold or preserves a literal CR before CRLF.
        // Accept only if the parser re-emits every expected row exactly.
        let crlf_crosses_threshold = source.len() <= MAX_CHUNK_SIZE
            && source.len() + source.bytes().filter(|&b| b == b'\n').count() > MAX_CHUNK_SIZE;
        if !self.witnesses.is_empty() || crlf_crosses_threshold || source.contains("\r\n") {
            let expanded = source.replace('\n', "\r\n");
            let _expanded = budget.frame(expanded.capacity());
            return self.proves(&expanded, expected, budget).await;
        }
        Ok(false)
    }
}

fn covers_retained_lines(
    cover: (u32, u32),
    cover_source: &str,
    row: (u32, u32),
    row_source: &str,
) -> bool {
    cover.0 <= row.0 && row.1 <= cover.1 && (cover != row || cover_source.contains(row_source))
}

type MergedLayout = (Vec<CodeChunk>, bool);

fn merged_layout(file_path: &str, fragment: &VerifiedFragment<'_>) -> Result<Option<MergedLayout>> {
    // Only outer pieces consume separators. A named expression can be emitted
    // again inside an outer piece without adding any parser input bytes.
    let (mut pieces, _) = parse_function_wrapper_chunks(file_path, fragment.source, true)?;
    pieces.dedup_by(|row, cover| {
        (cover.start_line, cover.start_col) <= (row.start_line, row.start_col)
            && (row.end_line, row.end_col) <= (cover.end_line, cover.end_col)
            && covers_retained_lines(
                (cover.start_line, cover.end_line),
                &cover.content,
                (row.start_line, row.end_line),
                &row.content,
            )
    });
    let boundaries = pieces.len().saturating_sub(1);
    if boundaries == 0 {
        return Ok(None);
    }
    let surplus = fragment.lines.len() - fragment.line_span();
    // Only replay geometries that establish a consistent source layout.
    if surplus == boundaries {
        Ok(Some((pieces, false)))
    } else if surplus == 2 * boundaries {
        Ok(Some((pieces, true)))
    } else {
        Ok(None)
    }
}

async fn prove_merged_source(
    replay: &WrapperReplay<'_, '_>,
    expected: &[String],
    budget: &mut SnapshotReplay<'_>,
) -> Result<bool> {
    let Some((pieces, inline)) = merged_layout(replay.file_path, replay.first)? else {
        return Ok(false);
    };
    let separators: &[&str] = if inline { &[" "] } else { &["\n", "\r\n"] };
    let _pieces = budget.frame(code_chunk_bytes(&pieces));
    for &separator in separators {
        let mut restored = String::with_capacity(replay.first.source.len());
        if !restore_merged_source(replay.first.source, &pieces, separator, &mut restored) {
            return Ok(false);
        }
        let _restored = budget.frame(restored.capacity());
        if replay.proves(&restored, expected, budget).await? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn restore_merged_source(
    mut stored: &str,
    pieces: &[CodeChunk],
    separator: &str,
    restored: &mut String,
) -> bool {
    for (i, piece) in pieces.iter().enumerate() {
        if i > 0 {
            let Some(remainder) = stored.strip_prefix("\n\n") else {
                return false;
            };
            stored = remainder;
            restored.push_str(separator);
        }
        let Some(remainder) = stored.strip_prefix(&piece.content) else {
            return false;
        };
        stored = remainder;
        restored.push_str(&piece.content);
    }
    stored.is_empty()
}

struct CoverPlan {
    groups: Vec<(usize, usize)>,
    next: Vec<Option<usize>>,
    contested: bool,
    layouts: Vec<Option<MergedLayout>>,
}

impl CoverPlan {
    fn retained_bytes(&self) -> usize {
        array_bytes(&self.groups)
            + array_bytes(&self.next)
            + array_bytes(&self.layouts)
            + self
                .layouts
                .iter()
                .flatten()
                .map(layout_bytes)
                .sum::<usize>()
    }

    async fn prepare(
        mut self,
        file_path: &str,
        rows: &[VerifiedFragment<'_>],
        budget: &mut SnapshotReplay<'_>,
    ) -> Result<Option<Self>> {
        if !budget.witnesses.iter().any(|w| {
            self.groups.iter().any(|&(first, last)| {
                rows[first].chunk.start_line <= w.start_line
                    && w.end_line <= rows[last].chunk.end_line
            })
        }) {
            return Ok(None);
        }
        self.layouts.reserve_exact(self.groups.len());
        let mut frame = budget.frame(0);
        let mut bytes = self.retained_bytes();
        for &(first, _) in &self.groups {
            let row = &rows[first];
            if row.line_aligned() {
                self.layouts.push(None);
            } else {
                frame.set(bytes);
                if !budget.materialize(row.source.len()).await {
                    return Ok(None);
                }
                let Some(layout) = merged_layout(file_path, row)? else {
                    return Ok(None);
                };
                bytes += layout_bytes(&layout);
                self.layouts.push(Some(layout));
            }
        }
        Ok(Some(self))
    }

    fn site_end(&self, rows: &[VerifiedFragment<'_>], start: usize) -> usize {
        let (first, last) = self.groups[start];
        let line = rows[first].chunk.start_line;
        if rows[last].chunk.end_line != line {
            return start + 1;
        }
        start
            + self.groups[start..]
                .iter()
                .take_while(|&&(first, last)| {
                    rows[first].chunk.start_line == line && rows[last].chunk.end_line == line
                })
                .count()
    }

    fn same_site_row(&self, rows: &[VerifiedFragment<'_>], left: usize, right: usize) -> bool {
        let left = &rows[self.groups[left].0];
        let right = &rows[self.groups[right].0];
        left.source == right.source
            && left.chunk.kind == right.chunk.kind
            && left.chunk.name == right.chunk.name
    }

    fn last_extra_site(&self, rows: &[VerifiedFragment<'_>]) -> Option<usize> {
        let mut last = None;
        let mut start = 0;
        while start < self.groups.len() {
            let end = self.site_end(rows, start);
            // Three or more rows and at least two distinct labels give
            // at least one order besides forward and reverse.
            if end - start > 2 && !self.same_site_row(rows, start, end - 1) {
                last = Some(start);
            }
            start = end;
        }
        last
    }

    fn site_order(
        &self,
        rows: &[VerifiedFragment<'_>],
        site: std::ops::Range<usize>,
    ) -> Vec<usize> {
        let mut representative = site.start;
        site.map(|index| {
            // Same bytes and row identity imply the same placement rules.
            // Preserve multiplicity without permuting interchangeable labels.
            if !self.same_site_row(rows, index, representative) {
                representative = index;
            }
            representative
        })
        .collect()
    }
}

fn covering_groups(
    rows: &[VerifiedFragment<'_>],
    by_start: &HashMap<u32, Vec<usize>>,
    order: &[usize],
    priority: &[usize],
    reverse: bool,
) -> CoverPlan {
    // Establish disjoint chains before sorting groups. A same-start expression
    // can outlast the first window without contributing any parser input bytes.
    let mut next = vec![None; rows.len()];
    let mut continued = vec![false; rows.len()];
    let mut contested = false;
    for position in 0..rows.len() {
        let index = order[if reverse {
            rows.len() - 1 - position
        } else {
            position
        }];
        let row = &rows[index];
        if !row.line_aligned() || row.lines.len() != SPLIT_WINDOW_LINES {
            continue;
        }
        let Some(next_line) = row.chunk.start_line.checked_add(SPLIT_STEP_LINES as u32) else {
            continue;
        };
        let mut best = None::<usize>;
        for &candidate in by_start.get(&next_line).into_iter().flatten() {
            if !row.is_followed_by_window(&rows[candidate]) {
                continue;
            }
            if continued[candidate] || best.is_some() {
                contested = true;
            }
            if !continued[candidate]
                && best.is_none_or(|current| {
                    if reverse {
                        priority[candidate] > priority[current]
                    } else {
                        priority[candidate] < priority[current]
                    }
                })
            {
                best = Some(candidate);
            }
        }
        if let Some(candidate) = best {
            next[index] = Some(candidate);
            continued[candidate] = true;
        }
    }
    let mut groups = Vec::new();
    for (first, continued) in continued.into_iter().enumerate() {
        if !continued {
            let mut last = first;
            while let Some(index) = next[last] {
                last = index;
            }
            groups.push((first, last));
        }
    }
    groups.sort_unstable_by_key(|&(first, last)| {
        (
            rows[first].chunk.start_line,
            std::cmp::Reverse(rows[last].chunk.end_line),
            first == last,
            if reverse && rows[first].chunk.start_line != rows[last].chunk.end_line {
                rows.len() - 1 - priority[first]
            } else {
                priority[first]
            },
        )
    });
    CoverPlan {
        groups,
        next,
        contested,
        layouts: Vec::new(),
    }
}

#[derive(Clone, Copy)]
enum OrderSearch {
    Legacy,
    All,
    ExtraOnly,
}

enum LayoutChoice {
    Select {
        index: usize,
        count: usize,
    },
    Order {
        indices: Vec<usize>,
        search: OrderSearch,
    },
}

// Backtrack only over alternatives actually encountered in a materialization.
// Neither the stack nor the work grows with the unvisited Cartesian product.
#[derive(Default)]
struct LayoutChoices {
    path: Vec<LayoutChoice>,
    used: usize,
    order_bytes: usize,
}

impl LayoutChoices {
    fn retained_bytes(&self) -> usize {
        array_bytes(&self.path) + self.order_bytes
    }

    fn choose<T: Copy>(&mut self, options: &[T]) -> T {
        if options.len() == 1 {
            return options[0];
        }
        if self.used == self.path.len() {
            self.path.push(LayoutChoice::Select {
                index: 0,
                count: options.len(),
            });
        }
        let LayoutChoice::Select { index, .. } = self.path[self.used] else {
            unreachable!("unchanged layout prefix")
        };
        self.used += 1;
        options[index]
    }

    fn choose_order(&mut self, search: OrderSearch, initial: impl FnOnce() -> Vec<usize>) -> usize {
        let choice = self.used;
        if choice == self.path.len() {
            let mut indices = initial();
            if matches!(search, OrderSearch::ExtraOnly) {
                advance_order(&mut indices);
            }
            self.order_bytes += array_bytes(&indices);
            self.path.push(LayoutChoice::Order { indices, search });
        }
        self.used += 1;
        choice
    }

    fn order(&self, choice: usize) -> &[usize] {
        let LayoutChoice::Order { indices, .. } = &self.path[choice] else {
            unreachable!("unchanged layout prefix")
        };
        indices
    }

    fn advance(&mut self) -> bool {
        for choice in &self.path[self.used..] {
            if let LayoutChoice::Order { indices, .. } = choice {
                self.order_bytes -= array_bytes(indices);
            }
        }
        self.path.truncate(std::mem::take(&mut self.used));
        while let Some(choice) = self.path.last_mut() {
            let advanced = match choice {
                LayoutChoice::Select { index, count } => {
                    *index += 1;
                    *index < *count
                }
                LayoutChoice::Order { indices, search } => match search {
                    OrderSearch::Legacy if indices.first() < indices.last() => {
                        indices.reverse();
                        true
                    }
                    OrderSearch::Legacy => false,
                    OrderSearch::All => advance_order(indices),
                    OrderSearch::ExtraOnly => {
                        advance_order(indices) && !indices.is_sorted_by(|left, right| left >= right)
                    }
                },
            };
            if advanced {
                return true;
            }
            if let LayoutChoice::Order { indices, .. } = choice {
                self.order_bytes -= array_bytes(indices);
            }
            self.path.pop();
        }
        false
    }
}

// The suffix after the rightmost ascent is descending. Increase the pivot
// by the smallest possible amount, then put the suffix in ascending order.
// Equal indices are interchangeable, so their swaps don't make new orders.
fn advance_order(order: &mut [usize]) -> bool {
    let Some(pivot) = order.windows(2).rposition(|pair| pair[0] < pair[1]) else {
        return false;
    };
    let successor = order
        .iter()
        .rposition(|&index| index > order[pivot])
        .expect("an ascent has a successor");
    order.swap(pivot, successor);
    order[pivot + 1..].reverse();
    true
}

fn matched_symbol_columns(
    row: &VerifiedFragment<'_>,
    witnesses: &[crate::IndexedFunctionWitness],
) -> Option<(u32, u32)> {
    let name = row.chunk.name.as_deref()?;
    let suffix = format!(":{name}:{}", row.chunk.kind);
    let mut matched = witnesses.iter().filter_map(|w| {
        if w.start_line != row.chunk.start_line || w.end_line != row.chunk.end_line {
            return None;
        }
        // The persisted identity carries columns; require a unique match on
        // kind, name and both lines before using them to place this row.
        let mut fields = w.prefix.strip_suffix(':')?.rsplitn(5, ':');
        let end_col = fields.next()?.parse().ok()?;
        fields.next()?;
        let start_col = fields.next()?.parse().ok()?;
        fields.next()?;
        fields.next()?.strip_suffix(&suffix)?;
        (end_col >= start_col).then_some((start_col, end_col))
    });
    let columns = matched.next()?;
    matched.next().is_none().then_some(columns)
}

#[derive(Default)]
struct CoverInput {
    text: String,
    line_starts: Vec<usize>,
    head: (usize, usize),
    prefix: String,
    normalized: String,
}

impl CoverInput {
    fn retained_bytes(&self) -> usize {
        self.text.capacity()
            + array_bytes(&self.line_starts)
            + self.prefix.capacity()
            + self.normalized.capacity()
    }

    async fn include(
        &mut self,
        file_path: &str,
        row: &VerifiedFragment<'_>,
        (end_line, source): (u32, &str),
        eol: &str,
        choices: &mut LayoutChoices,
        budget: &mut SnapshotReplay<'_>,
    ) -> Result<bool> {
        let mut frame = budget.frame(0);
        let start = row.chunk.start_line as usize - 1;
        let end = end_line as usize - 1;
        let contained = if end < self.line_starts.len() {
            let end_offset = self
                .line_starts
                .get(end + 1)
                .copied()
                .unwrap_or(self.text.len());
            frame.set(self.retained_bytes() + choices.retained_bytes());
            if !budget
                .materialize(end_offset - self.line_starts[start])
                .await
            {
                return Ok(false);
            }
            self.contains(start, end, source)
        } else {
            false
        };
        let opening = start + 1 < self.line_starts.len();
        if opening && (start != end || start != self.head.0) {
            // Interior rows cannot contribute bytes. Comparison can use the
            // splitter's normalized EOL, but final re-emission must be exact.
            return Ok(contained);
        }
        let inline = if start < self.line_starts.len() {
            let columns = matched_symbol_columns(row, budget.witnesses);
            let mut options = [Some(" "), Some(""), None];
            let mut count = 2;
            if contained {
                // A byte substring alone does not occupy a retained row.
                frame.set(self.retained_bytes() + choices.retained_bytes());
                if !budget.materialize(self.text.len()).await {
                    return Ok(false);
                }
                let (emitted, _) = parse_function_wrapper_chunks(file_path, &self.text, true)?;
                let mut matching = emitted.iter().filter(|chunk| {
                    chunk.start_line == row.chunk.start_line
                        && chunk.end_line == row.chunk.end_line
                        && chunk.chunk_type == row.chunk.kind
                        && chunk.name == row.chunk.name
                        && chunk.content == source
                });
                if let Some(columns) = columns {
                    if matching.any(|chunk| (chunk.start_col, chunk.end_col) == columns) {
                        return Ok(true);
                    }
                }
                // An empty preview may mean the prefix lacks syntax context.
                // Keep the byte-supported alternative provisional in that case.
                if emitted.is_empty() || (columns.is_none() && matching.next().is_some()) {
                    options = [None, Some(" "), Some("")];
                    count = 3;
                }
            }
            if let Some((start_col, end_col)) = columns {
                if start == end && (end_col - start_col) as usize == source.len() {
                    let offset = if opening {
                        self.head.1
                    } else {
                        self.text.len()
                    };
                    let col = offset - self.line_starts[start];
                    if opening {
                        if col != start_col as usize {
                            return Ok(false);
                        }
                    } else {
                        match (start_col as usize).checked_sub(col) {
                            Some(0) => options[0] = Some(""),
                            Some(1) => options[0] = Some(" "),
                            _ => return Ok(false),
                        }
                        count = 1;
                    }
                }
            }
            let Some(separator) = choices.choose(&options[..count]) else {
                return Ok(true);
            };
            separator
        } else {
            ""
        };
        if opening {
            let offset = self.head.1;
            frame.set(self.retained_bytes() + choices.retained_bytes());
            if !budget.materialize(self.text.len() - offset).await {
                return Ok(false);
            }
            self.prefix.clear();
            self.prefix.push_str(source);
            self.prefix.push_str(inline);
            self.text.insert_str(offset, &self.prefix);
            for position in &mut self.line_starts[start + 1..] {
                *position += self.prefix.len();
            }
            self.head.1 += self.prefix.len();
            return Ok(true);
        }
        if start < self.line_starts.len() {
            self.text.push_str(inline);
        } else {
            if self.line_starts.is_empty() {
                self.line_starts.push(0);
            }
            while self.line_starts.len() <= start {
                self.text.push_str(eol);
                self.line_starts.push(self.text.len());
            }
        }
        let offset = self.text.len();
        self.head = (start, offset);
        self.line_starts.extend(
            source
                .match_indices('\n')
                .map(|(index, _)| offset + index + 1),
        );
        self.text.push_str(source);
        Ok(true)
    }

    fn contains(&mut self, start: usize, end: usize, source: &str) -> bool {
        if end >= self.line_starts.len() {
            return false;
        }
        let next_line = self.line_starts.get(end + 1).copied();
        let line_end = next_line.map_or(self.text.len(), |offset| offset - 1);
        let cover = &self.text[self.line_starts[start]..line_end];
        if cover.contains(source) {
            return true;
        }
        // A corroborating window may have been emitted by split_large_chunk.
        // Apply its lines() semantics only to comparison, never to parser input.
        let cover = &self.text[self.line_starts[start]..next_line.unwrap_or(line_end)];
        if start == end || !cover.contains("\r\n") {
            return false;
        }
        self.normalized.clear();
        for (i, line) in cover.lines().enumerate() {
            if i != 0 {
                self.normalized.push('\n');
            }
            self.normalized.push_str(line);
        }
        self.normalized.contains(source)
    }
}

async fn prove_covering_input(
    file_path: &str,
    rows: &[VerifiedFragment<'_>],
    by_start: &HashMap<u32, Vec<usize>>,
    budget: &mut SnapshotReplay<'_>,
    keys: &RefCell<HashSet<String>>,
) -> Result<()> {
    if budget.exhausted || budget.witnesses.is_empty() || rows.len() < 2 {
        return Ok(());
    }
    let mut order: Vec<_> = (0..rows.len()).collect();
    order.sort_unstable_by_key(|&index| {
        let row = &rows[index];
        (
            row.chunk.start_line,
            std::cmp::Reverse(row.chunk.end_line),
            std::cmp::Reverse(row.source.len()),
            row.source,
            row.chunk.kind.as_str(),
            row.chunk.name.as_deref(),
        )
    });
    let mut priority = vec![0; rows.len()];
    for (rank, &index) in order.iter().enumerate() {
        priority[index] = rank;
    }
    let mut frame = budget.frame(array_bytes(&order) + array_bytes(&priority));
    let bytes = rows.iter().fold(0usize, |total, row| {
        total.saturating_add(row.source.len()).saturating_add(1)
    });
    let max_line = rows.iter().map(|row| row.chunk.end_line).max().unwrap_or(0) as usize;
    // Reserve room for assembled rows, sparse line gaps and construction
    // scratch. No allocation proportional to an unchecked stored line number.
    let work = bytes
        .saturating_mul(2)
        .saturating_add(max_line.saturating_mul(4));
    if !budget.materialize(work).await {
        return Ok(());
    }
    let plan = covering_groups(rows, by_start, &order, &priority, false);
    let contested = plan.contested;
    let plan = plan.prepare(file_path, rows, budget).await?;
    if budget.exhausted || (plan.is_none() && !contested) {
        return Ok(());
    }
    let mut retained = HashMap::with_capacity(rows.len());
    for row in rows {
        if retained
            .insert(row.chunk.key(), row.source)
            .is_some_and(|source| source != row.source)
        {
            return Ok(());
        }
    }
    let base_bytes = array_bytes(&order)
        + array_bytes(&priority)
        + table_bytes::<(String, &str)>(retained.capacity())
        + retained.keys().map(String::capacity).sum::<usize>();
    let primary_bytes = base_bytes + plan.as_ref().map_or(0, CoverPlan::retained_bytes);
    frame.set(primary_bytes);
    let mut replay = CoverReplay {
        input: CoverInput::default(),
        restored: String::new(),
        retained,
        work,
    };

    // Keep the entire legacy traversal (both EOLs and chain plans) ahead
    // of permutations. Reordering choices locally would still let new
    // orders at one site starve legacy combinations at another.
    if let Some(plan) = &plan {
        if replay_cover(file_path, rows, plan, &mut replay, budget, keys, None).await? {
            return Ok(());
        }
    }
    let alternate = if contested && !budget.exhausted {
        frame.set(primary_bytes + replay.input.retained_bytes() + replay.restored.capacity());
        covering_groups(rows, by_start, &order, &priority, true)
            .prepare(file_path, rows, budget)
            .await?
    } else {
        None
    };
    frame.set(primary_bytes + alternate.as_ref().map_or(0, CoverPlan::retained_bytes));
    if let Some(plan) = &alternate {
        if replay_cover(file_path, rows, plan, &mut replay, budget, keys, None).await? {
            return Ok(());
        }
    }
    for plan in plan.iter().chain(&alternate) {
        if budget.exhausted {
            break;
        }
        if let Some(last) = plan.last_extra_site(rows) {
            if replay_cover(file_path, rows, plan, &mut replay, budget, keys, Some(last)).await? {
                break;
            }
        }
    }
    Ok(())
}

struct CoverReplay<'a> {
    input: CoverInput,
    restored: String,
    retained: HashMap<String, &'a str>,
    work: usize,
}

async fn replay_cover(
    file_path: &str,
    rows: &[VerifiedFragment<'_>],
    plan: &CoverPlan,
    replay: &mut CoverReplay<'_>,
    budget: &mut SnapshotReplay<'_>,
    keys: &RefCell<HashSet<String>>,
    last_extra_site: Option<usize>,
) -> Result<bool> {
    let CoverReplay {
        input,
        restored,
        retained,
        work,
    } = replay;
    let mut frame = budget.frame(0);
    for eol in ["\n", "\r\n"] {
        let mut choices = LayoutChoices::default();
        loop {
            frame.set(restored.capacity() + input.retained_bytes() + choices.retained_bytes());
            if !budget.materialize(*work).await {
                return Ok(false);
            }
            input.text.clear();
            input.line_starts.clear();
            let mut complete = true;
            let mut site = 0..0;
            let mut site_choice = None;
            let mut used_extra_order = false;
            for position in 0..plan.groups.len() {
                if position == site.end {
                    site = position..plan.site_end(rows, position);
                    site_choice = (site.len() > 1).then(|| {
                        let search = match last_extra_site {
                            None => OrderSearch::Legacy,
                            // Exclude the already-visited all-legacy subtree instead
                            // of materializing it again and relying on digest dedup.
                            Some(last) if !used_extra_order && position == last => {
                                OrderSearch::ExtraOnly
                            }
                            Some(_) => OrderSearch::All,
                        };
                        let choice =
                            choices.choose_order(search, || plan.site_order(rows, site.clone()));
                        if !used_extra_order {
                            used_extra_order = match search {
                                OrderSearch::Legacy => false,
                                OrderSearch::ExtraOnly => true,
                                OrderSearch::All => {
                                    let order = choices.order(choice);
                                    !order.is_sorted()
                                        && !order.is_sorted_by(|left, right| left >= right)
                                }
                            };
                        }
                        choice
                    });
                }
                let index = site_choice.map_or(position, |choice| {
                    choices.order(choice)[position - site.start]
                });
                let (first, last) = plan.groups[index];
                let merged = &plan.layouts[index];
                let row = &rows[first];
                restored.clear();
                let source = if let Some((pieces, merged_inline)) = merged {
                    if !restore_merged_source(
                        row.source,
                        pieces,
                        if *merged_inline { " " } else { eol },
                        restored,
                    ) {
                        return Ok(false);
                    }
                    restored.as_str()
                } else if first != last {
                    restored.push_str(row.lines[0]);
                    let mut index = first;
                    let mut skip = 1;
                    loop {
                        for line in &rows[index].lines[skip..] {
                            restored.push_str(eol);
                            restored.push_str(line);
                        }
                        let Some(continuation) = plan.next[index] else {
                            break;
                        };
                        index = continuation;
                        skip = OVERLAP_LINES;
                    }
                    restored.as_str()
                } else {
                    row.source
                };
                frame.set(restored.capacity());
                if !input
                    .include(
                        file_path,
                        row,
                        (rows[last].chunk.end_line, source),
                        eol,
                        &mut choices,
                        budget,
                    )
                    .await?
                {
                    complete = false;
                    break;
                }
            }
            if complete {
                for suffix in ["", eol] {
                    input.text.push_str(suffix);
                    frame.set(
                        restored.capacity() + input.retained_bytes() + choices.retained_bytes(),
                    );
                    if !budget.authenticates(&input.text).await {
                        if budget.exhausted {
                            return Ok(false);
                        }
                        continue;
                    }
                    let (emitted, proof) =
                        parse_function_wrapper_chunks(file_path, &input.text, true)?;
                    let emitted_keys: Vec<_> =
                        emitted.iter().map(|row| emitted_row_key(row, 0)).collect();
                    let verified: HashSet<_> = emitted_keys
                        .iter()
                        .zip(&emitted)
                        .filter_map(|(key, chunk)| {
                            (retained.get(key) == Some(&chunk.content.as_str())).then_some(key)
                        })
                        .collect();
                    if verified.len() != retained.len() {
                        continue;
                    }
                    for wrapper in &proof.wrappers {
                        let wrapper_keys = &emitted_keys[wrapper.final_rows(&proof)];
                        if wrapper_keys.iter().all(|key| retained.contains_key(key)) {
                            keys.borrow_mut().extend(wrapper_keys.iter().cloned());
                        }
                    }
                    return Ok(true);
                }
            }
            if budget.exhausted || !choices.advance() {
                break;
            }
        }
    }
    Ok(false)
}

struct SnapshotInput {
    file_path: Rc<String>,
    chunks: Rc<Vec<crate::IndexedFunctionChunk>>,
    snapshot: crate::IndexedFunctionSnapshot,
}

struct SnapshotPass {
    pause: Rc<PauseState>,
    remaining: [usize; 3],
    first_pass: bool,
}

impl SnapshotInput {
    async fn prove(
        self,
        proof: Rc<FileReplayProof>,
        query: Rc<Cell<[usize; 3]>>,
        pass: SnapshotPass,
        live: Option<Rc<(Vec<CodeChunk>, FunctionProvenance)>>,
        matches_live_source: bool,
    ) -> Result<()> {
        let crate::IndexedFunctionSnapshot { rows, witnesses } = self.snapshot;
        let rows: Vec<_> = rows
            .into_iter()
            .filter_map(|i| self.chunks.get(i as usize))
            .collect();
        let mut budget = SnapshotReplay {
            query: &query,
            remaining: pass.remaining,
            first_pass: pass.first_pass.then_some(FIRST_PASS_REPLAY_LIMITS),
            witnesses: &witnesses,
            pause: &pass.pause,
            authenticated_bytes: 0,
            authenticated: HashMap::new(),
            exhausted: false,
        };
        let _input = budget.frame(
            array_bytes(&rows)
                + array_bytes(&witnesses)
                + witnesses
                    .iter()
                    .map(|w| w.id.capacity() + w.prefix.capacity())
                    .sum::<usize>(),
        );
        prove_indexed_snapshot(
            &self.file_path,
            &rows,
            live,
            matches_live_source,
            &mut budget,
            &proof.keys,
            &proof.distinct_expressions,
        )
        .await?;
        if budget.exhausted {
            proof.exhausted.set(true);
        }
        Ok(())
    }
}

impl FunctionReplay {
    pub(crate) fn discard(&mut self) {
        self.pending.clear();
        self.files.clear();
    }

    pub(crate) fn pending_high_water(&self) -> u32 {
        self.pending_high_water as u32
    }

    pub(crate) fn pending_bytes(&self) -> u32 {
        self.pending_bytes.get() as u32
    }

    fn reserve(&self, bytes: usize) -> PendingReservation {
        self.pending_bytes.set(self.pending_bytes.get() + bytes);
        PendingReservation {
            total: Rc::clone(&self.pending_bytes),
            bytes,
        }
    }

    pub(crate) fn queue(
        &mut self,
        file_path: String,
        chunks: Vec<crate::IndexedFunctionChunk>,
        snapshots: Vec<crate::IndexedFunctionSnapshot>,
        source: Option<&str>,
    ) -> Result<()> {
        let live = source
            .map(|source| parse_function_wrapper_chunks(&file_path, source, false).map(Rc::new))
            .transpose()?;
        let live_hash = source
            .filter(|_| {
                snapshots
                    .iter()
                    .any(|snapshot| !snapshot.witnesses.is_empty())
            })
            .map(crate::hasher::xxhash_content);
        let file_path = Rc::new(file_path);
        let chunks = Rc::new(chunks);
        let proof = Rc::<FileReplayProof>::default();
        let mut input_bytes = None;
        let mut shared_input = None;
        let mut deferred = Vec::new();
        let file_index = self.files.len() as u32;
        let mut cx = TaskContext::from_waker(Waker::noop());
        for (index, snapshot) in snapshots.into_iter().enumerate() {
            if snapshot.rows.is_empty() {
                continue;
            }
            let matches_live_source = live_hash
                .as_deref()
                .is_some_and(|hash| matches_parser_input(&snapshot.witnesses, hash));
            let input = SnapshotInput {
                file_path: Rc::clone(&file_path),
                chunks: Rc::clone(&chunks),
                snapshot,
            };
            let pause = Rc::<PauseState>::default();
            let mut replay = Box::pin(input.prove(
                Rc::clone(&proof),
                Rc::clone(&self.remaining),
                SnapshotPass {
                    pause: Rc::clone(&pause),
                    remaining: SNAPSHOT_REPLAY_LIMITS,
                    first_pass: true,
                },
                live.clone(),
                matches_live_source,
            ));
            if let Poll::Ready(result) = replay.as_mut().poll(&mut cx) {
                result?;
                continue;
            }

            let shared_bytes = if shared_input.is_none() {
                *input_bytes.get_or_insert_with(|| indexed_input_bytes(&file_path, &chunks))
            } else {
                0
            };
            let replay_bytes = std::mem::size_of_val(replay.as_ref().get_ref())
                + pause.heap_bytes.get()
                // PauseState Rc counters and the linked-list node.
                + std::mem::size_of::<(PauseState, PendingReplay, [usize; 4])>();
            let snapshot = index as u32;
            if shared_bytes + replay_bytes > PENDING_REPLAY_BYTES - self.pending_bytes.get() {
                // Only an ordinal and fixed-size work checkpoint survive
                // failed admission; reload in order after all first passes.
                // Already spent work still counts against both real limits.
                deferred.push(DeferredReplay {
                    snapshot,
                    remaining: pause.remaining.get(),
                });
                continue;
            }
            let input = shared_input.get_or_insert_with(|| Rc::new(self.reserve(shared_bytes)));
            let reservation = self.reserve(replay_bytes);
            self.pending_high_water = self.pending_high_water.max(self.pending_bytes.get());
            self.pending.push_back(PendingReplay {
                position: (file_index, snapshot),
                replay,
                _input: Rc::clone(input),
                _reservation: reservation,
            });
        }
        self.files.push(FileReplay { proof, deferred });
        Ok(())
    }

    pub(crate) fn finish(
        &mut self,
        mut reload: impl FnMut(u32, u32) -> Result<Option<crate::IndexedFunctionReplayInput>>,
    ) -> Result<Vec<crate::IndexedFunctionProof>> {
        let mut cx = TaskContext::from_waker(Waker::noop());
        let mut pending = std::mem::take(&mut self.pending).into_iter().peekable();
        let files = std::mem::take(&mut self.files);
        let mut results = Vec::with_capacity(files.len());
        for (file, FileReplay { proof, deferred }) in files.into_iter().enumerate() {
            let file = file as u32;
            for deferred in deferred {
                while pending
                    .peek()
                    .is_some_and(|p| p.position < (file, deferred.snapshot))
                {
                    let mut p = pending.next().expect("peeked replay");
                    complete_replay(p.replay.as_mut(), &mut cx)?;
                }
                if let Some(input) = reload(file, deferred.snapshot)? {
                    let input = SnapshotInput {
                        file_path: Rc::new(input.file_path),
                        chunks: Rc::new(input.chunks),
                        snapshot: input.snapshot,
                    };
                    let replay = input.prove(
                        Rc::clone(&proof),
                        Rc::clone(&self.remaining),
                        SnapshotPass {
                            pause: Rc::default(),
                            remaining: deferred.remaining,
                            first_pass: false,
                        },
                        None,
                        false,
                    );
                    complete_replay(std::pin::pin!(replay), &mut cx)?;
                }
            }
            while pending.peek().is_some_and(|p| p.position.0 == file) {
                let mut p = pending.next().expect("peeked replay");
                complete_replay(p.replay.as_mut(), &mut cx)?;
            }
            results.push(crate::IndexedFunctionProof {
                keys: proof.keys.take().into_iter().collect(),
                distinct_expressions: proof.distinct_expressions.take().into_iter().collect(),
                replay_budget_exhausted: proof.exhausted.get(),
            });
        }
        Ok(results)
    }
}

fn indexed_input_bytes(file_path: &String, chunks: &Vec<crate::IndexedFunctionChunk>) -> usize {
    file_path.capacity()
        + array_bytes(chunks)
        + chunks
            .iter()
            .map(|row| {
                row.kind.capacity() + row.hash.capacity() + string_bytes(&row.name)
                    + string_bytes(&row.source) + string_bytes(&row.embedding_text)
            })
            .sum::<usize>()
        // Three Rc payloads and their reference counts.
        + std::mem::size_of::<(String, Vec<crate::IndexedFunctionChunk>, PendingReservation, [usize; 6])>()
}

fn complete_replay(
    replay: Pin<&mut (impl Future<Output = Result<()>> + ?Sized)>,
    cx: &mut TaskContext<'_>,
) -> Result<()> {
    let Poll::Ready(result) = replay.poll(cx) else {
        unreachable!("only the first pass can yield");
    };
    result
}

async fn prove_indexed_snapshot(
    file_path: &str,
    chunks: &[&crate::IndexedFunctionChunk],
    live: Option<Rc<(Vec<CodeChunk>, FunctionProvenance)>>,
    matches_live_source: bool,
    budget: &mut SnapshotReplay<'_>,
    keys: &RefCell<HashSet<String>>,
    distinct_expressions: &RefCell<HashSet<String>>,
) -> Result<()> {
    let prove_retained_distinct = !matches_live_source
        && matches!(
            Language::from_extension(
                Path::new(file_path)
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .unwrap_or("")
            ),
            Language::TypeScript | Language::TypeScriptTsx
        );
    let mut fragments: Vec<_> = chunks
        .iter()
        .filter_map(|chunk| VerifiedFragment::from_indexed_text(chunk))
        .collect();
    if let Some(live) = live {
        let (emitted, proof) = live.as_ref();
        prove_live_function_rows(
            emitted,
            proof,
            chunks,
            &fragments,
            matches_live_source,
            &mut keys.borrow_mut(),
            &mut distinct_expressions.borrow_mut(),
        );
    }
    fragments.sort_unstable_by(|a, b| {
        (
            a.chunk.start_line,
            a.chunk.end_line,
            &a.chunk.kind,
            &a.chunk.name,
            a.source,
        )
            .cmp(&(
                b.chunk.start_line,
                b.chunk.end_line,
                &b.chunk.kind,
                &b.chunk.name,
                b.source,
            ))
    });
    let witnesses = budget.witnesses;
    let mut by_start = HashMap::<_, Vec<_>>::new();
    let mut by_end = HashMap::<_, Vec<_>>::new();
    for (index, fragment) in fragments.iter().enumerate() {
        if fragment.line_aligned() {
            by_start
                .entry(fragment.chunk.start_line)
                .or_default()
                .push(index);
        }
        by_end
            .entry(fragment.chunk.end_line)
            .or_default()
            .push(fragment);
    }
    let _rows = budget.frame(
        array_bytes(&fragments)
            + fragments
                .iter()
                .map(|row| array_bytes(&row.lines))
                .sum::<usize>()
            + table_bytes::<(u32, Vec<usize>)>(by_start.capacity())
            + by_start.values().map(array_bytes).sum::<usize>()
            + table_bytes::<(u32, Vec<&VerifiedFragment<'_>>)>(by_end.capacity())
            + by_end.values().map(array_bytes).sum::<usize>(),
    );
    let mut needs_covering_input = false;
    'anchors: for (index, first) in fragments.iter().enumerate() {
        let chunk = first.chunk;
        let first_key = chunk.key();
        let mut frame = budget.frame(first_key.capacity());
        let siblings = by_end.get(&chunk.start_line).map_or(&[][..], Vec::as_slice);
        let already_proven = keys.borrow().contains(&first_key);
        let has_indexed_opening = first.has_indexed_opening(siblings);
        if (already_proven && (matches_live_source || first.lines.len() != SPLIT_WINDOW_LINES))
            || (!has_indexed_opening && witnesses.is_empty())
        {
            continue;
        }
        let replay = WrapperReplay {
            file_path,
            first,
            merged: !first.line_aligned(),
            has_indexed_opening,
            witnesses,
        };
        if replay.merged {
            if !already_proven {
                if prove_merged_source(&replay, std::slice::from_ref(&first_key), budget).await? {
                    keys.borrow_mut().insert(first_key);
                } else {
                    needs_covering_input = true;
                }
            }
            continue;
        }
        if !matches!(
            chunk.kind.as_str(),
            "export_statement" | "decorated_definition"
        ) {
            continue;
        }
        if prove_retained_distinct
            && has_indexed_opening
            && chunk.kind == "export_statement"
            && chunk.name.is_some()
        {
            // A complete, independently hash-verified export can also prove
            // a distinct nested expression without live source. Never infer
            // the relationship from two different hashes alone.
            if let Some(same_end) = by_end.get(&chunk.end_line) {
                if same_end
                    .iter()
                    .any(|row| same_span_named_expression(chunk, row.chunk))
                    && budget.charge([1, first.source.len(), 0]).await
                {
                    let (emitted, proof) =
                        parse_function_wrapper_chunks(file_path, first.source, true)?;
                    let offset = chunk.start_line - 1;
                    for wrapper in &proof.wrappers {
                        let rows = wrapper.final_rows(&proof);
                        if rows.start() == rows.end()
                            && emitted_row_key(&emitted[*rows.start()], offset) == first_key
                        {
                            prove_distinct_expressions(
                                wrapper,
                                &proof,
                                chunk,
                                |index| {
                                    let key = emitted_row_key(&emitted[index], offset);
                                    same_end
                                        .iter()
                                        .find(|row| row.chunk.key() == key)
                                        .map(|row| row.chunk)
                                },
                                &mut distinct_expressions.borrow_mut(),
                            );
                        }
                    }
                }
            }
        }
        if !already_proven
            && replay
                .proves_windows(first.source, std::slice::from_ref(&first_key), budget)
                .await?
        {
            keys.borrow_mut().insert(first_key);
            continue;
        }
        needs_covering_input |= !already_proven;

        // Reconstruct only contiguous original windows. A gap (including
        // an opening window skipped by the minimum size) supplies no bytes.
        let mut current = index;
        let mut rest = Vec::new();
        while fragments[current].lines.len() == SPLIT_WINDOW_LINES {
            let window = &fragments[current];
            let next_line = window.chunk.start_line + SPLIT_STEP_LINES as u32;
            let Some(options) = by_start.get(&next_line) else {
                break;
            };
            let mut matching = options
                .iter()
                .copied()
                .filter(|&next| window.is_followed_by_window(&fragments[next]));
            let Some(next) = matching.next() else {
                break;
            };
            if matching.next().is_some() {
                continue 'anchors;
            }
            rest.push(next);
            current = next;
        }
        if rest.is_empty() {
            continue;
        }
        let mut source = first.source.to_owned();
        let mut expected = Vec::with_capacity(rest.len() + 1);
        expected.push(first_key);
        for next in rest {
            let next = &fragments[next];
            for line in &next.lines[OVERLAP_LINES..] {
                source.push('\n');
                source.push_str(line);
            }
            expected.push(next.chunk.key());
        }
        frame.set(
            source.capacity()
                + array_bytes(&expected)
                + expected.iter().map(String::capacity).sum::<usize>(),
        );
        if replay.proves_windows(&source, &expected, budget).await? {
            keys.borrow_mut().extend(expected);
        }
    }
    if needs_covering_input && fragments.len() == chunks.len() {
        prove_covering_input(file_path, &fragments, &by_start, budget, keys).await?;
    }
    Ok(())
}

fn prove_live_function_rows(
    emitted: &[CodeChunk],
    proof: &FunctionProvenance,
    chunks: &[&crate::IndexedFunctionChunk],
    retained: &[VerifiedFragment<'_>],
    matches_live_source: bool,
    keys: &mut HashSet<String>,
    distinct_expressions: &mut HashSet<String>,
) {
    if proof.wrappers.is_empty() {
        return;
    }
    let indexed: HashMap<_, _> = chunks.iter().map(|row| (row.key(), row)).collect();
    let matched: Vec<_> = emitted
        .iter()
        .map(|row| VerifiedFragment::new(indexed.get(&emitted_row_key(row, 0))?, &row.content))
        .collect();
    let mut by_end = HashMap::<_, Vec<_>>::new();
    for row in retained.iter().chain(matched.iter().flatten()) {
        by_end.entry(row.chunk.end_line).or_default().push(row);
    }
    for wrapper in &proof.wrappers {
        let span = wrapper.final_rows(proof);
        let start = *span.start();
        let Some(header) = wrapper.header_last_fragment else {
            // No surviving opening: trust only an authenticated original
            // parser input and re-emit the exact indexed continuation rows.
            if matches_live_source {
                keys.extend(matched[span].iter().flatten().map(|row| row.chunk.key()));
            }
            continue;
        };
        let header = proof.final_chunk_indices[header];
        let Some(first) = &matched[start] else {
            continue;
        };
        let siblings = by_end
            .get(&first.chunk.start_line)
            .map_or(&[][..], Vec::as_slice);
        // Without exact indexed parser input, live bytes can establish the
        // header, but cannot supply an omitted indexed opening.
        if (matches_live_source
            || (first.has_indexed_opening(siblings) && wrapper.has_opening_inside_row(first, 0)))
            && matched[start..=header].iter().all(Option::is_some)
        {
            keys.extend(matched[span].iter().flatten().map(|row| row.chunk.key()));
            prove_distinct_expressions(
                wrapper,
                proof,
                first.chunk,
                |index| matched[index].as_ref().map(|row| row.chunk),
                distinct_expressions,
            );
        }
    }
}

fn parse_file_chunks(
    file_path: &str,
    content: &str,
    lines_per_chunk: usize,
    function_wrappers: Option<&mut FunctionProvenance>,
) -> Result<Vec<CodeChunk>> {
    let ext = Path::new(file_path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("");

    let language = Language::from_extension(ext);

    if matches!(language, Language::Xml | Language::Svg) {
        return extract_markup_chunks(content, &language, None)
            .map_err(|error| anyhow!("Failed to parse markup file: {file_path}: {error:#}"));
    }

    if language == Language::Text {
        return Ok(chunk_by_lines(content, &language, lines_per_chunk));
    }

    let mut parser = Parser::new();

    let ts_language = match language {
        Language::TypeScript | Language::TypeScriptTsx => {
            tree_sitter_typescript::LANGUAGE_TSX.into()
        }
        Language::JavaScript | Language::JavaScriptJsx => tree_sitter_javascript::LANGUAGE.into(),
        Language::Python => tree_sitter_python::LANGUAGE.into(),
        Language::Rust => tree_sitter_rust::LANGUAGE.into(),
        Language::Swift => tree_sitter_swift::LANGUAGE.into(),
        Language::Go => tree_sitter_go::LANGUAGE.into(),
        Language::Kotlin => tree_sitter_kotlin_ng::LANGUAGE.into(),
        Language::Json => tree_sitter_json::LANGUAGE.into(),
        Language::Java => tree_sitter_java::LANGUAGE.into(),
        Language::CSharp => tree_sitter_c_sharp::LANGUAGE.into(),
        Language::Ruby => tree_sitter_ruby::LANGUAGE.into(),
        Language::Bash => tree_sitter_bash::LANGUAGE.into(),
        Language::C => tree_sitter_c::LANGUAGE.into(),
        Language::Cpp => tree_sitter_cpp::LANGUAGE.into(),
        Language::Metal => tree_sitter_cpp::LANGUAGE.into(),
        Language::Toml => tree_sitter_toml_ng::LANGUAGE.into(),
        Language::Yaml => tree_sitter_yaml::LANGUAGE.into(),
        Language::Php => tree_sitter_php::LANGUAGE_PHP.into(),
        Language::Zig => tree_sitter_zig::LANGUAGE.into(),
        Language::Gdscript => tree_sitter_gdscript::LANGUAGE.into(),
        Language::Matlab => tree_sitter_matlab::LANGUAGE.into(),
        Language::Apex => tree_sitter_sfapex::apex::LANGUAGE.into(),
        _ => return Ok(chunk_by_lines(content, &language, lines_per_chunk)),
    };

    parser.set_language(&ts_language)?;

    let tree = parser
        .parse(content, None)
        .ok_or_else(|| anyhow!("Failed to parse file: {}", file_path))?;
    if function_wrappers
        .as_ref()
        .is_some_and(|proof| proof.require_complete_syntax)
        && tree.root_node().has_error()
    {
        return Ok(Vec::new());
    }

    extract_chunks(
        &tree,
        content,
        &language,
        lines_per_chunk,
        function_wrappers,
    )
}

pub fn parse_file_as_text_internal(
    file_path: &str,
    content: &str,
    lines_per_chunk: usize,
) -> Result<Vec<CodeChunk>> {
    let ext = Path::new(file_path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("");

    let language = Language::from_extension(ext);
    Ok(chunk_by_lines(content, &language, lines_per_chunk))
}

pub fn parse_files_parallel(
    files: Vec<FileInput>,
    lines_per_chunk: usize,
    max_markup_chunks: Option<usize>,
    include_test_syntax: bool,
    include_module_syntax: bool,
) -> Result<Vec<ParsedFile>> {
    let results: Vec<ParsedFile> = files
        .par_iter()
        .filter_map(|file| {
            let mut test_syntax = include_test_syntax.then(TestSyntaxData::default);
            let language = Language::from_extension(
                Path::new(&file.path)
                    .extension()
                    .and_then(|extension| extension.to_str())
                    .unwrap_or(""),
            );
            let javascript = matches!(
                language,
                Language::JavaScript
                    | Language::JavaScriptJsx
                    | Language::TypeScript
                    | Language::TypeScriptTsx
            );
            let mut module_syntax = (javascript && (include_test_syntax || include_module_syntax))
                .then(ModuleSyntaxData::default);
            let parsed = parse_file_with_symbols_internal(
                &file.path,
                &file.content,
                lines_per_chunk,
                max_markup_chunks,
                test_syntax.as_mut(),
                module_syntax.as_mut(),
            );
            let (chunks, symbols, parse_failed) = match parsed {
                Ok((chunks, symbols)) => (chunks, symbols, false),
                Err(error) if is_markup_file_path(&file.path) => {
                    eprintln!("Failed to parse {}: {error:#}", file.path);
                    (Vec::new(), Vec::new(), true)
                }
                Err(_) => return None,
            };
            let hash = crate::hasher::xxhash_content(&file.content);
            Some(ParsedFile {
                path: file.path.clone(),
                chunks,
                symbols,
                hash,
                parse_failed,
                test_syntax,
                module_syntax,
            })
        })
        .collect();

    Ok(results)
}

fn parse_file_with_symbols_internal(
    file_path: &str,
    content: &str,
    lines_per_chunk: usize,
    max_markup_chunks: Option<usize>,
    test_syntax: Option<&mut TestSyntaxData>,
    module_syntax: Option<&mut ModuleSyntaxData>,
) -> Result<(Vec<CodeChunk>, Vec<ParsedSymbol>)> {
    let ext = Path::new(file_path)
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or("");
    let language = Language::from_extension(ext);

    if matches!(language, Language::Xml | Language::Svg) {
        return extract_markup_chunks(content, &language, max_markup_chunks)
            .map(|chunks| (chunks, Vec::new()))
            .with_context(|| format!("Failed to parse markup file: {file_path}"));
    }

    if language == Language::Text {
        return Ok((
            chunk_by_lines(content, &language, lines_per_chunk),
            Vec::new(),
        ));
    }

    let mut parser = Parser::new();
    let ts_language = match language {
        Language::TypeScript | Language::TypeScriptTsx => {
            tree_sitter_typescript::LANGUAGE_TSX.into()
        }
        Language::JavaScript | Language::JavaScriptJsx => tree_sitter_javascript::LANGUAGE.into(),
        Language::Python => tree_sitter_python::LANGUAGE.into(),
        Language::Rust => tree_sitter_rust::LANGUAGE.into(),
        Language::Swift => tree_sitter_swift::LANGUAGE.into(),
        Language::Go => tree_sitter_go::LANGUAGE.into(),
        Language::Kotlin => tree_sitter_kotlin_ng::LANGUAGE.into(),
        Language::Json => tree_sitter_json::LANGUAGE.into(),
        Language::Java => tree_sitter_java::LANGUAGE.into(),
        Language::CSharp => tree_sitter_c_sharp::LANGUAGE.into(),
        Language::Ruby => tree_sitter_ruby::LANGUAGE.into(),
        Language::Bash => tree_sitter_bash::LANGUAGE.into(),
        Language::C => tree_sitter_c::LANGUAGE.into(),
        Language::Cpp => tree_sitter_cpp::LANGUAGE.into(),
        Language::Metal => tree_sitter_cpp::LANGUAGE.into(),
        Language::Toml => tree_sitter_toml_ng::LANGUAGE.into(),
        Language::Yaml => tree_sitter_yaml::LANGUAGE.into(),
        Language::Php => tree_sitter_php::LANGUAGE_PHP.into(),
        Language::Zig => tree_sitter_zig::LANGUAGE.into(),
        Language::Gdscript => tree_sitter_gdscript::LANGUAGE.into(),
        Language::Matlab => tree_sitter_matlab::LANGUAGE.into(),
        Language::Apex => tree_sitter_sfapex::apex::LANGUAGE.into(),
        _ => {
            return Ok((
                chunk_by_lines(content, &language, lines_per_chunk),
                Vec::new(),
            ))
        }
    };

    parser.set_language(&ts_language)?;
    let tree = parser
        .parse(content, None)
        .ok_or_else(|| anyhow!("Failed to parse file: {}", file_path))?;
    let chunks = extract_chunks(&tree, content, &language, lines_per_chunk, None)?;
    let symbols = extract_symbols(&tree, content, &language);
    let include_constructor_owners = test_syntax.is_some();
    if let Some(syntax) = test_syntax {
        if matches!(
            language,
            Language::JavaScript
                | Language::JavaScriptJsx
                | Language::TypeScript
                | Language::TypeScriptTsx
        ) {
            *syntax = extract_test_syntax(&tree, content);
        }
    }
    if let Some(syntax) = module_syntax {
        if matches!(
            language,
            Language::JavaScript
                | Language::JavaScriptJsx
                | Language::TypeScript
                | Language::TypeScriptTsx
        ) {
            *syntax = crate::module_syntax::extract_from_tree(
                &tree,
                content,
                language,
                include_constructor_owners,
            );
        }
    }
    Ok((chunks, symbols))
}

fn extract_test_syntax(tree: &Tree, content: &str) -> TestSyntaxData {
    let root = tree.root_node();
    if root.has_error() {
        return TestSyntaxData::default();
    }
    let mut containers = Vec::new();
    let mut cursor = root.walk();
    loop {
        let node = cursor.node();
        if node.kind() == "call_expression" {
            if let (Some(function), Some(arguments)) = (
                node.child_by_field_name("function"),
                node.child_by_field_name("arguments"),
            ) {
                if function.kind() == "identifier"
                    && matches!(function.utf8_text(content.as_bytes()), Ok("it" | "test"))
                {
                    let mut arguments_cursor = arguments.walk();
                    let mut callbacks =
                        arguments
                            .named_children(&mut arguments_cursor)
                            .filter(|argument| {
                                matches!(
                                    argument.kind(),
                                    "arrow_function" | "function_expression" | "function"
                                )
                            });
                    if let Some(callback) = callbacks.next() {
                        if callbacks.next().is_none() {
                            if let Some(body) = callback.child_by_field_name("body") {
                                let start = node.start_position();
                                let end = node.end_position();
                                let body_start = body.start_position();
                                let body_end = body.end_position();
                                containers.push(TestContainerData {
                                    start_line: start.row as u32 + 1,
                                    start_col: start.column as u32,
                                    end_line: end.row as u32 + 1,
                                    end_col: end.column as u32,
                                    start_byte: node.start_byte() as u32,
                                    end_byte: node.end_byte() as u32,
                                    body_start_line: body_start.row as u32 + 1,
                                    body_start_col: body_start.column as u32,
                                    body_end_line: body_end.row as u32 + 1,
                                    body_end_col: body_end.column as u32,
                                });
                            }
                        }
                    }
                }
            }
        }
        if cursor.goto_first_child() {
            continue;
        }
        loop {
            if cursor.goto_next_sibling() {
                break;
            }
            if !cursor.goto_parent() {
                return TestSyntaxData {
                    valid: true,
                    containers,
                };
            }
        }
    }
}

fn is_markup_file_path(file_path: &str) -> bool {
    let extension = Path::new(file_path)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    matches!(
        Language::from_extension(extension),
        Language::Xml | Language::Svg
    )
}

fn extract_symbols(tree: &Tree, source: &str, language: &Language) -> Vec<ParsedSymbol> {
    let mut symbols = Vec::new();
    let mut cursor = tree.root_node().walk();
    extract_symbol_nodes(&mut cursor, source, language, &mut symbols, 0);
    symbols
}

fn extract_symbol_nodes(
    cursor: &mut tree_sitter::TreeCursor,
    source: &str,
    language: &Language,
    symbols: &mut Vec<ParsedSymbol>,
    depth: usize,
) {
    const MAX_RECURSION_DEPTH: usize = 1024;

    loop {
        let node = cursor.node();
        if (is_semantic_node(node.kind(), language) || is_kotlin_property_parameter(node, language))
            && node.kind() != "export_statement"
        {
            if let Some(name) = extract_name(cursor, source, language) {
                symbols.push(ParsedSymbol {
                    name,
                    kind: semantic_chunk_type(&node, source, language),
                    start_line: node.start_position().row as u32 + 1,
                    start_col: node.start_position().column as u32,
                    end_line: node.end_position().row as u32 + 1,
                    end_col: node.end_position().column as u32,
                    language: language.as_str().to_string(),
                });
            }
            if matches!(node.kind(), "function_expression" | "generator_function")
                && node.child_by_field_name("name").is_some()
            {
                if let Some(binding_name) = extract_arrow_binding_name(node, source) {
                    if node
                        .child_by_field_name("name")
                        .is_some_and(|name| source[name.byte_range()] != binding_name)
                    {
                        symbols.push(ParsedSymbol {
                            name: binding_name,
                            kind: semantic_chunk_type(&node, source, language),
                            start_line: node.start_position().row as u32 + 1,
                            start_col: node.start_position().column as u32,
                            end_line: node.end_position().row as u32 + 1,
                            end_col: node.end_position().column as u32,
                            language: language.as_str().to_string(),
                        });
                    }
                }
            }
        }

        if depth <= MAX_RECURSION_DEPTH && cursor.goto_first_child() {
            extract_symbol_nodes(cursor, source, language, symbols, depth + 1);
            cursor.goto_parent();
        }

        if !cursor.goto_next_sibling() {
            break;
        }
    }
}

fn extract_chunks(
    tree: &Tree,
    source: &str,
    language: &Language,
    lines_per_chunk: usize,
    mut function_wrappers: Option<&mut FunctionProvenance>,
) -> Result<Vec<CodeChunk>> {
    let mut chunks = Vec::new();
    let root = tree.root_node();
    let mut cursor = root.walk();

    extract_semantic_nodes(
        &mut cursor,
        source,
        language,
        &mut chunks,
        0,
        false,
        function_wrappers.as_mut().map(|proof| &mut proof.wrappers),
    );

    if chunks.is_empty() {
        return Ok(chunk_by_lines(source, language, lines_per_chunk));
    }

    merge_small_chunks(
        &mut chunks,
        function_wrappers.map(|proof| &mut proof.final_chunk_indices),
    );
    if *language == Language::Swift {
        deduplicate_chunks_by_span_and_content(&mut chunks);
    }

    Ok(chunks)
}

fn deduplicate_chunks_by_span_and_content(chunks: &mut Vec<CodeChunk>) {
    let keep = {
        let mut seen = HashSet::with_capacity(chunks.len());
        let mut keep = vec![false; chunks.len()];

        for (index, chunk) in chunks.iter().enumerate().rev() {
            if seen.insert((chunk.start_line, chunk.end_line, chunk.content.as_str())) {
                keep[index] = true;
            }
        }

        keep
    };

    let mut index = 0;
    chunks.retain(|_| {
        let retain = keep[index];
        index += 1;
        retain
    });
}

fn function_wrapper_header_end(
    node: tree_sitter::Node<'_>,
    language: &Language,
) -> Option<ChunkStart> {
    let declaration = match node.kind() {
        "export_statement" => node
            .child_by_field_name("declaration")
            .or_else(|| node.child_by_field_name("value")),
        "decorated_definition" => node.child_by_field_name("definition"),
        "function_definition" if *language == Language::Python => Some(node),
        _ => return None,
    }?;
    if !matches!(
        declaration.kind(),
        "function_declaration"
            | "function_definition"
            | "function_expression"
            | "function"
            | "generator_function_declaration"
            | "generator_function"
            | "arrow_function"
    ) {
        return None;
    }
    let end = declaration
        .child_by_field_name("body")
        .map_or_else(|| declaration.end_position(), |body| body.start_position());
    Some((end.row as u32 + 1, end.column as u32))
}

fn extract_semantic_nodes(
    cursor: &mut tree_sitter::TreeCursor,
    source: &str,
    language: &Language,
    chunks: &mut Vec<CodeChunk>,
    depth: usize,
    named_expressions_only: bool,
    mut function_wrappers: Option<&mut Vec<FunctionWrapper>>,
) {
    #[cfg(debug_assertions)]
    let start = Instant::now();
    #[cfg(debug_assertions)]
    {
        let mut stats = PERF_STATS.lock().unwrap();
        stats.extract_semantic_nodes_calls += 1;
        stats.max_depth_reached = stats.max_depth_reached.max(depth);
    }

    const MAX_RECURSION_DEPTH: usize = 1024;
    let skip_children = depth > MAX_RECURSION_DEPTH;
    if skip_children {
        #[cfg(debug_assertions)]
        {
            PERF_STATS.lock().unwrap().recursion_depth_exceeded_count += 1;
        }
    }
    loop {
        let node = cursor.node();
        let node_type = node.kind();
        let mut enclosing_export = None;

        let is_semantic =
            is_semantic_node(node_type, language) || is_kotlin_property_parameter(node, language);
        // Ruby modules are containers rather than useful retrieval units. Emit
        // their nested declarations, but not overlapping module chunks whose
        // content duplicates those declarations.
        let is_named_function_expression =
            matches!(node_type, "function_expression" | "generator_function")
                && node.child_by_field_name("name").is_some();
        let emit_semantic_chunk = is_semantic
            && (!named_expressions_only || is_named_function_expression)
            && !(*language == Language::Ruby && node_type == "module");

        if emit_semantic_chunk {
            let semantic_start_node = if *language == Language::Metal {
                node.parent()
                    .filter(|parent| parent.kind() == "template_declaration")
                    .unwrap_or(node)
            } else {
                node
            };
            let mut start_byte = semantic_start_node.start_byte();
            let end_byte = node.end_byte();

            let leading_comment = find_leading_comment(&node, source, language);
            if let Some((comment_start, _comment_text)) = &leading_comment {
                start_byte = *comment_start;
            }

            let content = &source[start_byte..end_byte];
            let name = extract_name(cursor, source, language);
            let preserve_small_declaration = match language {
                Language::JavaScript
                | Language::JavaScriptJsx
                | Language::TypeScript
                | Language::TypeScriptTsx => {
                    name.is_some()
                        && (matches!(
                            node_type,
                            "function_declaration"
                                | "generator_function_declaration"
                                | "function_expression"
                                | "generator_function"
                        ) || (node_type == "export_statement"
                            && node
                                .child_by_field_name("declaration")
                                .is_some_and(|child| {
                                    child.kind() == "generator_function_declaration"
                                })))
                }
                Language::Swift | Language::Kotlin => name.is_some(),
                Language::Bash => node_type == "function_definition",
                Language::C => node_type == "function_definition",
                Language::Cpp => matches!(
                    node_type,
                    "function_definition" | "class_specifier" | "struct_specifier"
                ),
                Language::Metal => true,
                _ => false,
            };

            if content.len() >= MIN_CHUNK_SIZE || preserve_small_declaration {
                let (start_line, start_col) = if leading_comment.is_some() {
                    let prefix = &source[..start_byte];
                    let line = prefix.bytes().filter(|byte| *byte == b'\n').count() as u32 + 1;
                    let col = prefix.rsplit('\n').next().unwrap_or_default().len() as u32;
                    (line, col)
                } else {
                    (
                        semantic_start_node.start_position().row as u32 + 1,
                        semantic_start_node.start_position().column as u32,
                    )
                };

                let chunk = CodeChunk {
                    content: content.to_string(),
                    start_line,
                    start_col,
                    end_line: node.end_position().row as u32 + 1,
                    end_col: node.end_position().column as u32,
                    chunk_type: semantic_chunk_type(&node, source, language),
                    name,
                    language: language.as_str().to_string(),
                };
                let first = chunks.len();

                if content.len() <= MAX_CHUNK_SIZE {
                    chunks.push(chunk);
                } else {
                    split_large_chunk(chunk, chunks);
                }
                // Query-only provenance: retain original wrapper identity through
                // splitting, then match the syntax-bearing prefix after merging.
                if let Some(wrappers) = function_wrappers.as_deref_mut() {
                    if let Some(header_end) = function_wrapper_header_end(node, language) {
                        // Track whether retained bytes cover the original opening.
                        // An authenticated original parse can prove rows even
                        // when splitting dropped that opening completely.
                        let mut covered = (start_line, start_col);
                        let header_last_fragment = chunks[first..]
                            .iter()
                            .enumerate()
                            .take_while(|(_, fragment)| {
                                if (fragment.start_line, fragment.start_col) > covered {
                                    return false;
                                }
                                covered = (fragment.end_line, fragment.end_col);
                                true
                            })
                            .find(|(_, fragment)| {
                                (fragment.end_line, fragment.end_col) >= header_end
                            })
                            .map(|(offset, _)| first + offset);
                        if first < chunks.len()
                            && (header_last_fragment.is_some()
                                || (node_type == "export_statement" && !node.has_error()))
                        {
                            let end = chunks.len();
                            if matches!(language, Language::TypeScript | Language::TypeScriptTsx)
                                && !node.has_error()
                                && node
                                    .child_by_field_name("declaration")
                                    .is_some_and(|child| {
                                        matches!(
                                            child.kind(),
                                            "function_declaration"
                                                | "generator_function_declaration"
                                        )
                                    })
                            {
                                enclosing_export = Some((wrappers.len(), end));
                            }
                            wrappers.push(FunctionWrapper {
                                header_last_fragment,
                                fragments: first..end,
                                opening_lines: (start_line, chunks[first].end_line),
                                whole_input: start_byte == 0 && end_byte == source.len(),
                                nested_expressions: end..end,
                            });
                        }
                    }
                }
            }
        }

        let descend_into_metal_type = *language == Language::Metal
            && matches!(
                node_type,
                "class_specifier" | "struct_specifier" | "union_specifier"
            );
        let descend_into_ruby_module = *language == Language::Ruby && node_type == "module";
        let descend_into_ts_abstract_class =
            matches!(language, Language::TypeScript | Language::TypeScriptTsx)
                && node_type == "abstract_class_declaration";
        let should_descend = !is_semantic
            || matches!(language, Language::Swift | Language::Kotlin)
            || descend_into_metal_type
            || descend_into_ts_abstract_class
            || descend_into_ruby_module;
        // Preserve the existing enclosing chunks, while finding explicitly named
        // function expressions inside assignments, exports, properties, and bodies.
        let find_nested_expressions = matches!(
            language,
            Language::JavaScript
                | Language::JavaScriptJsx
                | Language::TypeScript
                | Language::TypeScriptTsx
        );
        if (should_descend || find_nested_expressions)
            && !skip_children
            && cursor.goto_first_child()
        {
            extract_semantic_nodes(
                cursor,
                source,
                language,
                chunks,
                depth + 1,
                named_expressions_only || (find_nested_expressions && !should_descend),
                function_wrappers.as_deref_mut(),
            );
            cursor.goto_parent();
        }
        if let Some((index, start)) = enclosing_export {
            function_wrappers.as_deref_mut().expect("recorded wrapper")[index].nested_expressions =
                start..chunks.len();
        }

        if !cursor.goto_next_sibling() {
            break;
        }
    }

    #[cfg(debug_assertions)]
    {
        let elapsed = start.elapsed().as_micros();
        PERF_STATS.lock().unwrap().extract_semantic_nodes_time += elapsed;
    }
}

fn find_leading_comment(
    node: &tree_sitter::Node,
    source: &str,
    language: &Language,
) -> Option<(usize, String)> {
    #[cfg(debug_assertions)]
    let start = Instant::now();
    #[cfg(debug_assertions)]
    {
        PERF_STATS.lock().unwrap().find_leading_comment_calls += 1;
    }

    let mut prev = node.prev_sibling();
    let mut comments = Vec::new();
    let max_comment_siblings = if *language == Language::Swift {
        usize::MAX
    } else {
        5
    };

    while let Some(sibling) = prev {
        if comments.len() >= max_comment_siblings {
            break;
        }
        if is_comment_node(sibling.kind(), language) {
            let start = sibling.start_byte();
            let end = sibling.end_byte();
            comments.push((start, end));
            prev = sibling.prev_sibling();
        } else {
            break;
        }
    }

    if comments.is_empty() {
        return find_matlab_leading_comment(node, source, language);
    }

    comments.reverse();
    let first_start = comments.first().map(|(s, _)| *s)?;
    let combined: String = comments
        .into_iter()
        .map(|(start, end)| &source[start..end])
        .collect::<Vec<_>>()
        .join("\n");

    #[cfg(debug_assertions)]
    {
        let elapsed = start.elapsed().as_micros();
        PERF_STATS.lock().unwrap().find_leading_comment_time += elapsed;
    }

    Some((first_start, combined))
}

fn find_matlab_leading_comment(
    node: &tree_sitter::Node,
    source: &str,
    language: &Language,
) -> Option<(usize, String)> {
    if *language != Language::Matlab {
        return None;
    }

    let prefix = &source[..node.start_byte()];
    let mut line_start = 0;
    let mut lines = Vec::new();

    for segment in prefix.split_inclusive('\n') {
        let line = segment.trim_end_matches(['\r', '\n']);
        lines.push((line_start, line));
        line_start += segment.len();
    }

    let mut comments = Vec::new();
    for (start, line) in lines.into_iter().rev() {
        let trimmed = line.trim_start();
        if trimmed.is_empty() {
            break;
        }
        if trimmed.starts_with('%') {
            comments.push((start, line));
            continue;
        }
        break;
    }

    if comments.is_empty() {
        return None;
    }

    comments.reverse();
    let first_start = comments.first().map(|(start, _)| *start)?;
    let combined = comments
        .into_iter()
        .map(|(_, line)| line)
        .collect::<Vec<_>>()
        .join("\n");

    Some((first_start, combined))
}

fn is_comment_node(node_type: &str, language: &Language) -> bool {
    match language {
        Language::TypeScript
        | Language::TypeScriptTsx
        | Language::JavaScript
        | Language::JavaScriptJsx => matches!(node_type, "comment"),
        Language::Python => matches!(node_type, "comment"),
        Language::Rust => matches!(node_type, "line_comment" | "block_comment"),
        Language::Swift => matches!(node_type, "comment" | "multiline_comment"),
        Language::Go => matches!(node_type, "comment"),
        Language::Kotlin => matches!(node_type, "line_comment" | "block_comment"),
        Language::Java => matches!(node_type, "line_comment" | "block_comment"),
        Language::CSharp => matches!(node_type, "comment"),
        Language::Ruby => matches!(node_type, "comment"),
        Language::Bash => matches!(node_type, "comment"),
        Language::C | Language::Cpp | Language::Metal => matches!(node_type, "comment"),
        Language::Toml => matches!(node_type, "comment"),
        Language::Yaml => matches!(node_type, "comment"),
        Language::Php => matches!(node_type, "comment"),
        Language::Zig => matches!(node_type, "comment"),
        Language::Gdscript => matches!(node_type, "comment"),
        Language::Matlab => matches!(node_type, "comment"),
        Language::Apex => matches!(node_type, "line_comment" | "block_comment"),
        _ => false,
    }
}

struct PerfStats {
    extract_semantic_nodes_calls: usize,
    extract_semantic_nodes_time: u128,
    find_leading_comment_calls: usize,
    find_leading_comment_time: u128,
    extract_name_calls: usize,
    extract_name_time: u128,
    is_semantic_node_calls: usize,
    is_semantic_node_time: u128,
    recursion_depth_exceeded_count: usize,
    max_depth_reached: usize,
}

impl PerfStats {
    fn new() -> Self {
        Self {
            extract_semantic_nodes_calls: 0,
            extract_semantic_nodes_time: 0,
            find_leading_comment_calls: 0,
            find_leading_comment_time: 0,
            extract_name_calls: 0,
            extract_name_time: 0,
            is_semantic_node_calls: 0,
            is_semantic_node_time: 0,
            recursion_depth_exceeded_count: 0,
            max_depth_reached: 0,
        }
    }

    fn print(&self) {
        eprintln!("=== Parser Performance Stats ===");
        eprintln!(
            "extract_semantic_nodes: {} calls, {} us",
            self.extract_semantic_nodes_calls, self.extract_semantic_nodes_time
        );
        eprintln!(
            "find_leading_comment: {} calls, {} us",
            self.find_leading_comment_calls, self.find_leading_comment_time
        );
        eprintln!(
            "extract_name: {} calls, {} us",
            self.extract_name_calls, self.extract_name_time
        );
        eprintln!(
            "is_semantic_node: {} calls, {} us",
            self.is_semantic_node_calls, self.is_semantic_node_time
        );
        eprintln!(
            "recursion_depth_exceeded: {} times",
            self.recursion_depth_exceeded_count
        );
        eprintln!("max_depth_reached: {}", self.max_depth_reached);
    }
}

pub fn print_parser_perf_stats() {
    PERF_STATS.lock().unwrap().print();
}

static PERF_STATS: LazyLock<Mutex<PerfStats>> = LazyLock::new(|| Mutex::new(PerfStats::new()));
static TS_SEMANTIC_NODES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = HashSet::new();
    // Original 10 types
    set.insert("function_declaration");
    set.insert("generator_function_declaration");
    set.insert("generator_function");
    set.insert("function_expression");
    set.insert("arrow_function");
    set.insert("method_definition");
    set.insert("class_declaration");
    set.insert("interface_declaration");
    set.insert("type_alias_declaration");
    set.insert("enum_declaration");
    set.insert("export_statement");
    set.insert("lexical_declaration");
    set.insert("abstract_class_declaration");
    // Added 5 most common statement types
    set.insert("expression_statement");
    set.insert("if_statement");
    set.insert("for_statement");
    set.insert("return_statement");
    set.insert("try_statement");
    set.insert("while_statement");
    set.insert("statement_block");
    set.insert("for_in_statement");
    set
});
static PYTHON_SEMANTIC_NODES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = HashSet::new();
    set.insert("function_definition");
    set.insert("class_definition");
    set.insert("decorated_definition");
    set
});
static RUST_SEMANTIC_NODES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = HashSet::new();
    set.insert("function_item");
    set.insert("impl_item");
    set.insert("struct_item");
    set.insert("enum_item");
    set.insert("trait_item");
    set.insert("mod_item");
    set.insert("macro_definition");
    set
});
static SWIFT_SEMANTIC_NODES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = HashSet::new();
    set.insert("class_declaration");
    set.insert("protocol_declaration");
    set.insert("function_declaration");
    set.insert("protocol_function_declaration");
    set.insert("init_declaration");
    set.insert("deinit_declaration");
    set.insert("subscript_declaration");
    set
});
static GO_SEMANTIC_NODES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = HashSet::new();
    set.insert("function_declaration");
    set.insert("method_declaration");
    set.insert("type_declaration");
    set.insert("type_spec");
    set
});
static JAVA_SEMANTIC_NODES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = HashSet::new();
    set.insert("class_declaration");
    set.insert("method_declaration");
    set.insert("constructor_declaration");
    set.insert("interface_declaration");
    set.insert("enum_declaration");
    set.insert("annotation_type_declaration");
    set
});
static CSHARP_SEMANTIC_NODES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = HashSet::new();
    set.insert("class_declaration");
    set.insert("method_declaration");
    set.insert("constructor_declaration");
    set.insert("interface_declaration");
    set.insert("enum_declaration");
    set.insert("struct_declaration");
    set.insert("record_declaration");
    set.insert("property_declaration");
    set
});
static RUBY_SEMANTIC_NODES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = HashSet::new();
    set.insert("method");
    set.insert("singleton_method");
    set.insert("class");
    set.insert("module");
    set
});
static BASH_SEMANTIC_NODES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = HashSet::new();
    set.insert("function_definition");
    set
});
static C_SEMANTIC_NODES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = HashSet::new();
    set.insert("function_definition");
    set.insert("struct_specifier");
    set.insert("enum_specifier");
    set.insert("type_definition");
    set
});
static CPP_SEMANTIC_NODES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = HashSet::new();
    set.insert("function_definition");
    set.insert("class_specifier");
    set.insert("struct_specifier");
    set.insert("enum_specifier");
    set.insert("namespace_definition");
    set.insert("template_declaration");
    set
});
static METAL_SEMANTIC_NODES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = HashSet::new();
    set.insert("function_definition");
    set.insert("class_specifier");
    set.insert("struct_specifier");
    set.insert("union_specifier");
    set.insert("enum_specifier");
    set.insert("type_definition");
    set.insert("alias_declaration");
    set
});
static TOML_SEMANTIC_NODES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = HashSet::new();
    set.insert("table");
    set.insert("table_array_element");
    set
});
static YAML_SEMANTIC_NODES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = HashSet::new();
    set.insert("block_mapping_pair");
    set.insert("block_sequence");
    set
});
static PHP_SEMANTIC_NODES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = HashSet::new();
    set.insert("function_definition");
    set.insert("method_declaration");
    set.insert("class_declaration");
    set.insert("interface_declaration");
    set.insert("trait_declaration");
    set.insert("enum_declaration");
    set
});
static ZIG_SEMANTIC_NODES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = HashSet::new();
    set.insert("function_declaration");
    set.insert("test_declaration");
    set.insert("struct_declaration");
    set.insert("enum_declaration");
    set.insert("union_declaration");
    set.insert("opaque_declaration");
    set.insert("error_set_declaration");
    set
});
// GDScript grammar (PrestonKnopp/tree-sitter-gdscript). Declaration-like
// nodes only — variable_statement is intentionally excluded because
// module-level `var foo = ...` lines would generate one chunk per
// variable and drown out real declarations.
static GDSCRIPT_SEMANTIC_NODES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = HashSet::new();
    set.insert("function_definition");
    set.insert("constructor_definition");
    set.insert("class_definition");
    set.insert("enum_definition");
    set.insert("signal_statement");
    set.insert("const_statement");
    set.insert("class_name_statement");
    set
});
static MATLAB_SEMANTIC_NODES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = HashSet::new();
    set.insert("function_definition");
    set.insert("class_definition");
    set
});
// Apex grammar (tree-sitter-sfapex) is Java-derived: the declaration node
// kinds match Java exactly, plus `trigger_declaration` which is unique to
// Apex (Salesforce database triggers). Verified against tree-sitter-sfapex
// 3.0 by parsing representative classes/triggers/interfaces.
static APEX_SEMANTIC_NODES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = HashSet::new();
    set.insert("class_declaration");
    set.insert("method_declaration");
    set.insert("constructor_declaration");
    set.insert("interface_declaration");
    set.insert("enum_declaration");
    set.insert("trigger_declaration");
    set
});

fn is_semantic_node(node_type: &str, language: &Language) -> bool {
    #[cfg(debug_assertions)]
    let start = Instant::now();
    #[cfg(debug_assertions)]
    {
        PERF_STATS.lock().unwrap().is_semantic_node_calls += 1;
    }

    let result = match language {
        Language::TypeScript
        | Language::TypeScriptTsx
        | Language::JavaScript
        | Language::JavaScriptJsx => TS_SEMANTIC_NODES.contains(node_type),
        Language::Python => PYTHON_SEMANTIC_NODES.contains(node_type),
        Language::Rust => RUST_SEMANTIC_NODES.contains(node_type),
        Language::Swift => SWIFT_SEMANTIC_NODES.contains(node_type),
        Language::Go => GO_SEMANTIC_NODES.contains(node_type),
        Language::Kotlin => matches!(
            node_type,
            "class_declaration"
                | "object_declaration"
                | "companion_object"
                | "function_declaration"
                | "property_declaration"
                | "type_alias"
        ),
        Language::Java => JAVA_SEMANTIC_NODES.contains(node_type),
        Language::CSharp => CSHARP_SEMANTIC_NODES.contains(node_type),
        Language::Ruby => RUBY_SEMANTIC_NODES.contains(node_type),
        Language::Bash => BASH_SEMANTIC_NODES.contains(node_type),
        Language::C => C_SEMANTIC_NODES.contains(node_type),
        Language::Cpp => CPP_SEMANTIC_NODES.contains(node_type),
        Language::Metal => METAL_SEMANTIC_NODES.contains(node_type),
        Language::Toml => TOML_SEMANTIC_NODES.contains(node_type),
        Language::Yaml => YAML_SEMANTIC_NODES.contains(node_type),
        Language::Php => PHP_SEMANTIC_NODES.contains(node_type),
        Language::Zig => ZIG_SEMANTIC_NODES.contains(node_type),
        Language::Gdscript => GDSCRIPT_SEMANTIC_NODES.contains(node_type),
        Language::Matlab => MATLAB_SEMANTIC_NODES.contains(node_type),
        Language::Apex => APEX_SEMANTIC_NODES.contains(node_type),
        _ => false,
    };

    #[cfg(debug_assertions)]
    {
        let elapsed = start.elapsed().as_micros();
        PERF_STATS.lock().unwrap().is_semantic_node_time += elapsed;
    }

    result
}

fn is_kotlin_property_parameter(node: tree_sitter::Node<'_>, language: &Language) -> bool {
    if *language != Language::Kotlin || node.kind() != "class_parameter" {
        return false;
    }
    let mut cursor = node.walk();
    let is_property = node
        .children(&mut cursor)
        .any(|child| matches!(child.kind(), "val" | "var"));
    is_property
}

pub(crate) fn semantic_chunk_type(
    node: &tree_sitter::Node,
    source: &str,
    language: &Language,
) -> String {
    if *language == Language::Kotlin {
        return match node.kind() {
            "class_declaration" => {
                let mut cursor = node.walk();
                if node
                    .children(&mut cursor)
                    .any(|child| child.kind() == "interface")
                {
                    "interface_declaration"
                } else {
                    let mut cursor = node.walk();
                    let modifiers = node
                        .named_children(&mut cursor)
                        .find(|child| child.kind() == "modifiers");
                    let mut kind = "class_declaration";
                    if let Some(modifiers) = modifiers {
                        let mut cursor = modifiers.walk();
                        for modifier in modifiers.named_children(&mut cursor) {
                            match &source[modifier.byte_range()] {
                                "enum" => kind = "enum_declaration",
                                "annotation" => kind = "annotation_type_declaration",
                                _ => {}
                            }
                        }
                    }
                    kind
                }
            }
            "object_declaration" | "companion_object" => "class_declaration",
            "type_alias" => "type_alias_declaration",
            "class_parameter" => "property_declaration",
            "function_declaration"
                if node.parent().is_some_and(|parent| {
                    matches!(parent.kind(), "class_body" | "enum_class_body")
                }) =>
            {
                "method_declaration"
            }
            kind => kind,
        }
        .to_string();
    }

    if matches!(
        language,
        Language::JavaScript
            | Language::JavaScriptJsx
            | Language::TypeScript
            | Language::TypeScriptTsx
    ) {
        if node.kind() == "generator_function_declaration"
            || (node.kind() == "export_statement"
                && node
                    .child_by_field_name("declaration")
                    .is_some_and(|child| child.kind() == "generator_function_declaration"))
        {
            return "function_declaration".to_string();
        }
        if matches!(node.kind(), "function_expression" | "generator_function") {
            return "function".to_string();
        }
    }

    if matches!(language, Language::TypeScript | Language::TypeScriptTsx)
        && node.kind() == "abstract_class_declaration"
    {
        return "class_declaration".to_string();
    }

    if *language != Language::Swift {
        return node.kind().to_string();
    }

    if node.kind() == "class_declaration" {
        if let Some(declaration_kind) = node.child_by_field_name("declaration_kind") {
            return match &source[declaration_kind.byte_range()] {
                "class" => "class_declaration",
                "struct" => "struct_declaration",
                "enum" => "enum_declaration",
                "actor" => "actor_declaration",
                "extension" => "extension_declaration",
                _ => "class_declaration",
            }
            .to_string();
        }
    }

    if node.kind() == "function_declaration"
        && node
            .parent()
            .map(|parent| matches!(parent.kind(), "class_body" | "enum_class_body"))
            .unwrap_or(false)
    {
        return "method_declaration".to_string();
    }

    node.kind().to_string()
}

fn extract_name(
    cursor: &tree_sitter::TreeCursor,
    source: &str,
    language: &Language,
) -> Option<String> {
    #[cfg(debug_assertions)]
    let start = Instant::now();
    #[cfg(debug_assertions)]
    {
        PERF_STATS.lock().unwrap().extract_name_calls += 1;
    }

    let node = cursor.node();
    if *language == Language::Ruby && matches!(node.kind(), "method" | "singleton_method") {
        // Ruby method names may be operators, setters, or predicates. The
        // declaration's name field owns that spelling; never borrow a singleton
        // receiver, parameter, or body identifier.
        return node
            .child_by_field_name("name")
            .map(|name| source[name.byte_range()].to_string());
    }

    if *language == Language::Kotlin {
        // Use declaration-specific fields, never receiver/return type identifiers.
        let name_node = match node.kind() {
            "type_alias" => node.child_by_field_name("type"),
            "property_declaration" => {
                let mut cursor = node.walk();
                let variable = node
                    .named_children(&mut cursor)
                    .find(|child| child.kind() == "variable_declaration");
                variable.and_then(|variable| {
                    let mut cursor = variable.walk();
                    let name = variable
                        .named_children(&mut cursor)
                        .find(|child| child.kind() == "identifier");
                    name
                })
            }
            "class_parameter" => {
                let mut cursor = node.walk();
                let name = node
                    .named_children(&mut cursor)
                    .find(|child| child.kind() == "identifier");
                name
            }
            _ => node.child_by_field_name("name"),
        };
        return name_node
            .map(|name| source[name.byte_range()].trim_matches('`').to_string())
            .or_else(|| (node.kind() == "companion_object").then(|| "Companion".to_string()));
    }

    let fixed_name = match node.kind() {
        "init_declaration" => Some("init"),
        "deinit_declaration" => Some("deinit"),
        "subscript_declaration" => Some("subscript"),
        _ => None,
    };
    if let Some(name) = fixed_name {
        #[cfg(debug_assertions)]
        {
            let elapsed = start.elapsed().as_micros();
            PERF_STATS.lock().unwrap().extract_name_time += elapsed;
        }
        return Some(name.to_string());
    }

    if node.kind() == "arrow_function" {
        let name = extract_arrow_binding_name(node, source);
        #[cfg(debug_assertions)]
        {
            let elapsed = start.elapsed().as_micros();
            PERF_STATS.lock().unwrap().extract_name_time += elapsed;
        }
        return name;
    }

    if matches!(node.kind(), "function_expression" | "generator_function") {
        // Named expressions retain their self binding; anonymous functions own only an explicit variable binding.
        if let Some(name) = node.child_by_field_name("name") {
            return Some(source[name.byte_range()].to_string());
        }
        return extract_arrow_binding_name(node, source);
    }

    if *language == Language::Metal {
        if matches!(node.kind(), "function_definition" | "type_definition") {
            if let Some(declarator) = node.child_by_field_name("declarator") {
                if let Some(name) = extract_declarator_name(declarator, source) {
                    #[cfg(debug_assertions)]
                    {
                        let elapsed = start.elapsed().as_micros();
                        PERF_STATS.lock().unwrap().extract_name_time += elapsed;
                    }
                    return Some(name);
                }
            }
        }
        if let Some(name_node) = node.child_by_field_name("name") {
            if let Some(name) = extract_declarator_name(name_node, source) {
                #[cfg(debug_assertions)]
                {
                    let elapsed = start.elapsed().as_micros();
                    PERF_STATS.lock().unwrap().extract_name_time += elapsed;
                }
                return Some(name);
            }
        }
        if let Some(name) = extract_declarator_name(node, source) {
            #[cfg(debug_assertions)]
            {
                let elapsed = start.elapsed().as_micros();
                PERF_STATS.lock().unwrap().extract_name_time += elapsed;
            }
            return Some(name);
        }
    }

    let extract_identifier = |n: tree_sitter::Node| -> Option<String> {
        let kind = n.kind();
        if kind == "identifier"
            || kind == "simple_identifier"
            || kind == "property_identifier"
            || kind == "property_name"
            || kind == "type_identifier"
            || (kind == "field_identifier" && *language == Language::Go)
            || (kind == "constant" && *language == Language::Ruby)
            || kind == "namespace_identifier"
            || kind == "custom_operator"
            || kind == "name"
            || kind == "word"
        {
            return Some(source[n.start_byte()..n.end_byte()].to_string());
        }

        if kind == "user_type" {
            for index in (0..n.named_child_count()).rev() {
                let Some(child) = n.named_child(index.try_into().unwrap()) else {
                    continue;
                };
                if child.kind() == "type_identifier" {
                    return Some(source[child.start_byte()..child.end_byte()].to_string());
                }
            }
        }
        None
    };

    if let Some(name_node) = node.child_by_field_name("name") {
        if let Some(name) = extract_identifier(name_node) {
            #[cfg(debug_assertions)]
            {
                let elapsed = start.elapsed().as_micros();
                PERF_STATS.lock().unwrap().extract_name_time += elapsed;
            }
            return Some(name);
        }

        if matches!(
            node.kind(),
            "function_declaration" | "protocol_function_declaration"
        ) && !name_node.is_named()
        {
            #[cfg(debug_assertions)]
            {
                let elapsed = start.elapsed().as_micros();
                PERF_STATS.lock().unwrap().extract_name_time += elapsed;
            }
            return Some(source[name_node.byte_range()].to_string());
        }
    }

    if node.kind() == "function_definition" {
        if let Some(declarator) = node.child_by_field_name("declarator") {
            if let Some(name) = extract_declarator_name(declarator, source) {
                #[cfg(debug_assertions)]
                {
                    let elapsed = start.elapsed().as_micros();
                    PERF_STATS.lock().unwrap().extract_name_time += elapsed;
                }
                return Some(name);
            }
        }
    }

    for i in 0..node.child_count() {
        if let Some(child) = node.child(i.try_into().unwrap()) {
            if let Some(name) = extract_identifier(child) {
                #[cfg(debug_assertions)]
                {
                    let elapsed = start.elapsed().as_micros();
                    PERF_STATS.lock().unwrap().extract_name_time += elapsed;
                }
                return Some(name);
            }
        }
    }

    if node.kind() == "export_statement" {
        for i in 0..node.child_count() {
            if let Some(child) = node.child(i.try_into().unwrap()) {
                let child_kind = child.kind();
                if matches!(
                    child_kind,
                    "function_declaration"
                        | "generator_function_declaration"
                        | "class_declaration"
                        | "interface_declaration"
                        | "type_alias_declaration"
                        | "enum_declaration"
                        | "lexical_declaration"
                        | "abstract_class_declaration"
                ) {
                    for j in 0..child.child_count() {
                        if let Some(grandchild) = child.child(j.try_into().unwrap()) {
                            if let Some(name) = extract_identifier(grandchild) {
                                #[cfg(debug_assertions)]
                                {
                                    let elapsed = start.elapsed().as_micros();
                                    PERF_STATS.lock().unwrap().extract_name_time += elapsed;
                                }
                                return Some(name);
                            }
                        }
                    }

                    if child_kind == "lexical_declaration" {
                        for j in 0..child.child_count() {
                            if let Some(declarator) = child.child(j.try_into().unwrap()) {
                                if declarator.kind() == "variable_declarator" {
                                    for k in 0..declarator.child_count() {
                                        if let Some(name_node) =
                                            declarator.child(k.try_into().unwrap())
                                        {
                                            if name_node.kind() == "identifier" {
                                                #[cfg(debug_assertions)]
                                                {
                                                    let elapsed = start.elapsed().as_micros();
                                                    PERF_STATS.lock().unwrap().extract_name_time +=
                                                        elapsed;
                                                }
                                                return Some(
                                                    source[name_node.start_byte()
                                                        ..name_node.end_byte()]
                                                        .to_string(),
                                                );
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    #[cfg(debug_assertions)]
    {
        let elapsed = start.elapsed().as_micros();
        PERF_STATS.lock().unwrap().extract_name_time += elapsed;
    }

    None
}

fn extract_declarator_name(node: tree_sitter::Node<'_>, source: &str) -> Option<String> {
    if matches!(
        node.kind(),
        "identifier" | "field_identifier" | "type_identifier" | "operator_name"
    ) {
        return Some(source[node.start_byte()..node.end_byte()].to_string());
    }

    if let Some(name) = node.child_by_field_name("name") {
        if let Some(result) = extract_declarator_name(name, source) {
            return Some(result);
        }
    }

    if let Some(declarator) = node.child_by_field_name("declarator") {
        if let Some(result) = extract_declarator_name(declarator, source) {
            return Some(result);
        }
    }

    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        if let Some(result) = extract_declarator_name(child, source) {
            return Some(result);
        }
    }

    None
}

fn extract_arrow_binding_name(node: tree_sitter::Node<'_>, source: &str) -> Option<String> {
    let parent = node.parent()?;
    if parent.kind() != "variable_declarator" {
        return None;
    }

    if let Some(name_node) = parent.child_by_field_name("name") {
        if let Some(name) = extract_declarator_name(name_node, source) {
            return Some(name);
        }
    }

    extract_declarator_name(parent, source)
}

fn split_large_chunk(chunk: CodeChunk, chunks: &mut Vec<CodeChunk>) {
    let lines: Vec<&str> = chunk.content.lines().collect();
    let total_lines = lines.len();

    if total_lines <= 1 {
        chunks.push(chunk);
        return;
    }

    let lines_per_chunk = SPLIT_WINDOW_LINES;
    let step_size = SPLIT_STEP_LINES;
    let mut start = 0;

    while start < total_lines {
        let end = std::cmp::min(start + lines_per_chunk, total_lines);
        let sub_content: String = lines[start..end].join("\n");

        if sub_content.len() >= MIN_CHUNK_SIZE {
            chunks.push(CodeChunk {
                content: sub_content,
                start_line: chunk.start_line + start as u32,
                start_col: if start == 0 { chunk.start_col } else { 0 },
                end_line: chunk.start_line + end as u32 - 1,
                end_col: if end == total_lines {
                    chunk.end_col
                } else {
                    lines[end - 1].len() as u32
                },
                chunk_type: chunk.chunk_type.clone(),
                name: chunk.name.clone(),
                language: chunk.language.clone(),
            });
        }

        if end >= total_lines {
            break;
        }
        start += step_size;
    }
}

fn merge_small_chunks(
    chunks: &mut Vec<CodeChunk>,
    mut final_chunk_indices: Option<&mut Vec<usize>>,
) {
    if let Some(indices) = final_chunk_indices.as_deref_mut() {
        indices.reserve(chunks.len());
        if chunks.len() == 1 {
            indices.push(0);
        }
    }
    if chunks.len() < 2 {
        return;
    }

    let mut merged = Vec::with_capacity(chunks.len());
    let mut current: Option<CodeChunk> = None;

    for chunk in chunks.drain(..) {
        let Some(mut cur) = current.take() else {
            if let Some(indices) = final_chunk_indices.as_deref_mut() {
                indices.push(0);
            }
            current = Some(chunk);
            continue;
        };

        let is_preserved_call_graph_symbol =
            |candidate: &CodeChunk| match candidate.language.as_str() {
                "javascript" | "jsx" | "typescript" | "tsx" => {
                    matches!(
                        candidate.chunk_type.as_str(),
                        "function_declaration" | "function"
                    ) && candidate.name.is_some()
                }
                "bash" | "c" => candidate.chunk_type == "function_definition",
                "cpp" => matches!(
                    candidate.chunk_type.as_str(),
                    "function_definition" | "class_specifier" | "struct_specifier"
                ),
                "swift" | "kotlin" => candidate.name.is_some(),
                "metal" => true,
                _ => false,
            };
        let can_merge_without_losing_symbol =
            !is_preserved_call_graph_symbol(&cur) && !is_preserved_call_graph_symbol(&chunk);

        if can_merge_without_losing_symbol
            && cur.content.len() < MIN_CHUNK_SIZE * 2
            && cur.content.len() + chunk.content.len() <= MAX_CHUNK_SIZE
            && cur.end_line + 1 >= chunk.start_line
        {
            cur.content.push_str("\n\n");
            cur.content.push_str(&chunk.content);
            cur.end_line = chunk.end_line;
            cur.end_col = chunk.end_col;
            current = Some(cur);
        } else {
            merged.push(cur);
            current = Some(chunk);
        }
        if let Some(indices) = final_chunk_indices.as_deref_mut() {
            indices.push(merged.len());
        }
    }

    if let Some(cur) = current {
        merged.push(cur);
    }

    *chunks = merged;
}

fn chunk_by_lines(content: &str, language: &Language, lines_per_chunk: usize) -> Vec<CodeChunk> {
    let lines: Vec<&str> = content.lines().collect();
    let total_lines = lines.len();

    if total_lines == 0 {
        return Vec::new();
    }

    // Defense in depth: the config layer clamps linesPerChunk to >= 1, but this pub fn is
    // also reachable through the napi API with an explicit 0, which would make step_size 0
    // and hang the loop below. Treat anything below 1 as 1 (one line per chunk).
    let lines_per_chunk = lines_per_chunk.max(1);

    // Cap the overlap so it stays at or below ~25% of the window. At the default
    // lines_per_chunk (30) the overlap is min(3, 7) = 3, which is bit-identical to
    // the previous hardcoded behavior. Smaller opt-in windows shrink the overlap so
    // the chunks do not collapse into near-duplicates.
    let overlap = OVERLAP_LINES.min(lines_per_chunk / 4);
    let step_size = lines_per_chunk.saturating_sub(overlap);
    let mut chunks = Vec::new();
    let mut start = 0;

    while start < total_lines {
        let end = std::cmp::min(start + lines_per_chunk, total_lines);
        let sub_content: String = lines[start..end].join("\n");

        if !sub_content.trim().is_empty() {
            chunks.push(CodeChunk {
                content: sub_content,
                start_line: start as u32 + 1,
                start_col: 0,
                end_line: end as u32,
                end_col: lines[end - 1].len() as u32,
                chunk_type: "block".to_string(),
                name: None,
                language: language.as_str().to_string(),
            });
        }

        if end >= total_lines {
            break;
        }
        start += step_size;
    }

    chunks
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_javascript_family_named_expression_declarations() {
        let source = "module.exports = function getCallers() { return []; };\n\
exports.load = async function loadNamed() { return 1; };\n\
const alias = function* generatorNamed() { yield 2; };\n\
const object = { property: function propertyNamed() {} };\n\
exports.stream = async function* streamNamed() { yield 3; };\n\
exports.anonymous = function(parameter) { return parameter; };\n\
exports.generator = function*(parameter) { yield parameter; };";
        for path in [
            "expressions.js",
            "expressions.jsx",
            "expressions.ts",
            "expressions.tsx",
        ] {
            let (_chunks, symbols) =
                parse_file_with_symbols_internal(path, source, 30, None, None, None).unwrap();
            let names = [
                "getCallers",
                "loadNamed",
                "generatorNamed",
                "alias",
                "propertyNamed",
                "streamNamed",
            ];
            assert_eq!(
                symbols
                    .iter()
                    .filter(|symbol| symbol.kind == "function")
                    .map(|symbol| symbol.name.as_str())
                    .collect::<Vec<_>>(),
                names
            );
            let alias = symbols
                .iter()
                .find(|symbol| symbol.name == "alias" && symbol.kind == "function")
                .unwrap();
            let self_binding = symbols
                .iter()
                .find(|symbol| symbol.name == "generatorNamed")
                .unwrap();
            assert_eq!(
                (
                    alias.start_line,
                    alias.start_col,
                    alias.end_line,
                    alias.end_col
                ),
                (
                    self_binding.start_line,
                    self_binding.start_col,
                    self_binding.end_line,
                    self_binding.end_col
                )
            );
            assert!(!symbols
                .iter()
                .any(|symbol| symbol.kind == "function" && symbol.name == "parameter"));
        }
    }

    #[test]
    fn test_kotlin_same_line_nested_class_closures_preserve_following_declarations() {
        let source = r#"class Named { companion object Factory { fun build(): String = "factory-body" } }
fun after(): String = "following-function"
val answer: Int = 7"#;
        let mut parser = Parser::new();
        parser
            .set_language(&tree_sitter_kotlin_ng::LANGUAGE.into())
            .unwrap();
        let tree = parser.parse(source, None).unwrap();
        assert!(
            !tree.root_node().has_error(),
            "Valid nested class closures must not create recovery nodes: {}",
            tree.root_node().to_sexp()
        );
        for path in ["nested.kt", "nested.kts"] {
            let (chunks, symbols) =
                parse_file_with_symbols_internal(path, source, 30, None, None, None).unwrap();
            let expected = vec![
                ("Named", "class_declaration"),
                ("Factory", "class_declaration"),
                ("build", "method_declaration"),
                ("after", "function_declaration"),
                ("answer", "property_declaration"),
            ];
            assert_eq!(
                symbols
                    .iter()
                    .map(|symbol| (symbol.name.as_str(), symbol.kind.as_str()))
                    .collect::<Vec<_>>(),
                expected
            );
            assert_eq!(
                chunks
                    .iter()
                    .map(|chunk| (chunk.name.as_deref().unwrap(), chunk.chunk_type.as_str()))
                    .collect::<Vec<_>>(),
                expected
            );
            let build = chunks
                .iter()
                .find(|chunk| chunk.name.as_deref() == Some("build"))
                .unwrap();
            assert_eq!(build.content, r#"fun build(): String = "factory-body""#);
            let after = chunks
                .iter()
                .find(|chunk| chunk.name.as_deref() == Some("after"))
                .unwrap();
            assert_eq!(after.start_line, 2);
            assert_eq!(after.end_line, 2);
            assert_eq!(
                after.content,
                r#"fun after(): String = "following-function""#
            );
            let answer = symbols
                .iter()
                .find(|symbol| symbol.name == "answer")
                .unwrap();
            assert_eq!(answer.start_line, 3);
            assert_eq!(answer.end_line, 3);
        }
    }

    fn assert_php_parses_without_errors(content: &str) {
        let mut parser = Parser::new();
        parser
            .set_language(&tree_sitter_php::LANGUAGE_PHP.into())
            .unwrap();
        let tree = parser.parse(content, None).unwrap();

        assert!(
            !tree.root_node().has_error(),
            "Expected valid PHP syntax without ERROR nodes, got: {}",
            tree.root_node().to_sexp()
        );
    }

    const MODERN_SWIFT_FIXTURE: &str =
        include_str!("../../tests/fixtures/swift/ModernService.swift");

    fn parse_swift_syntax(source: &str) -> Tree {
        let mut parser = Parser::new();
        parser
            .set_language(&tree_sitter_swift::LANGUAGE.into())
            .expect("tree-sitter-swift 0.7.3 should load");
        let tree = parser
            .parse(source, None)
            .expect("Swift parsing should return a tree");
        assert!(
            !tree.root_node().has_error(),
            "Unexpected Swift ERROR/MISSING node:\n{}",
            tree.root_node().to_sexp()
        );
        tree
    }

    fn collect_swift_declaration_kinds(
        node: tree_sitter::Node<'_>,
        source: &str,
        kinds: &mut Vec<String>,
    ) {
        if node.kind() == "class_declaration" {
            let declaration_kind = node
                .child_by_field_name("declaration_kind")
                .expect("Swift class_declaration should expose declaration_kind");
            kinds.push(source[declaration_kind.byte_range()].to_string());
        }

        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            collect_swift_declaration_kinds(child, source, kinds);
        }
    }

    #[test]
    fn test_swift_grammar_node_types_contract() {
        let node_types: Vec<serde_json::Value> =
            serde_json::from_str(tree_sitter_swift::NODE_TYPES).unwrap();

        for expected in [
            "class_declaration",
            "protocol_declaration",
            "function_declaration",
            "protocol_function_declaration",
            "init_declaration",
            "deinit_declaration",
            "subscript_declaration",
            "call_expression",
            "navigation_expression",
            "constructor_expression",
            "import_declaration",
            "inheritance_specifier",
            "simple_identifier",
            "type_identifier",
            "comment",
            "multiline_comment",
        ] {
            assert!(
                node_types.iter().any(|node| node["type"] == expected),
                "tree-sitter-swift 0.7.3 NODE_TYPES is missing {expected}"
            );
        }

        let class_declaration = node_types
            .iter()
            .find(|node| node["type"] == "class_declaration")
            .unwrap();
        let declaration_kinds = class_declaration["fields"]["declaration_kind"]["types"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|entry| entry["type"].as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            declaration_kinds,
            ["actor", "class", "enum", "extension", "struct"]
        );
    }

    #[test]
    fn test_swift_grammar_parses_modern_fixture_without_errors() {
        let tree = parse_swift_syntax(MODERN_SWIFT_FIXTURE);
        let syntax = tree.root_node().to_sexp();

        for expected in [
            "protocol_declaration",
            "protocol_function_declaration",
            "function_declaration",
            "init_declaration",
            "deinit_declaration",
            "subscript_declaration",
            "await_expression",
            "try_expression",
            "lambda_literal",
        ] {
            assert!(syntax.contains(expected), "AST should contain {expected}");
        }

        let mut declaration_kinds = Vec::new();
        collect_swift_declaration_kinds(
            tree.root_node(),
            MODERN_SWIFT_FIXTURE,
            &mut declaration_kinds,
        );
        for expected in ["actor", "class", "enum", "extension", "struct"] {
            assert!(
                declaration_kinds.iter().any(|kind| kind == expected),
                "AST should contain Swift declaration kind {expected}: {declaration_kinds:?}"
            );
        }
    }

    #[test]
    fn test_swift_call_syntax_shapes_have_no_errors() {
        let source = r#"
import Foundation
import struct Foundation.Date

class Child: Base, Runnable {
    func run() async throws {
        direct()
        self.method()
        super.method()
        object?.method()
        Type()
        Module.Type()
        generic<Int>()
        object.method<Int>()
        Type.init()
        try await asyncWork()
        withTaskGroup { group in group.cancelAll() }
    }
}
"#;
        let tree = parse_swift_syntax(source);
        let syntax = tree.root_node().to_sexp();

        for expected in [
            "call_expression",
            "navigation_expression",
            "constructor_expression",
            "await_expression",
            "try_expression",
            "lambda_literal",
            "import_declaration",
            "inheritance_specifier",
        ] {
            assert!(syntax.contains(expected), "AST should contain {expected}");
        }
    }

    #[test]
    fn test_parse_typescript() {
        let content = r#"
	function greet(name: string): string {
	    return `Hello, ${name}!`;
}

class Greeter {
    private name: string;

    constructor(name: string) {
        this.name = name;
    }

    greet(): string {
        return `Hello, ${this.name}!`;
    }
}
"#;

        let chunks = parse_file_internal("test.ts", content, 30).unwrap();
        assert!(!chunks.is_empty());
    }

    #[test]
    fn test_extract_arrow_function_name_uses_variable_binding() {
        let content = r#"
	const handle = (event: string) => {
	  return event.toLowerCase();
	};

	const normalize = (value: number) => value * 2;
	const values = [1, 2].map(item => item * 2);
	"#;

        let (_chunks, symbols) =
            parse_file_with_symbols_internal("arrows.ts", content, 30, None, None, None)
                .expect("should parse TypeScript arrow functions");

        let arrow_names: Vec<String> = symbols
            .iter()
            .filter(|symbol| symbol.kind == "arrow_function")
            .map(|symbol| symbol.name.clone())
            .collect();

        assert!(arrow_names.iter().any(|name| name == "handle"));
        assert!(arrow_names.iter().any(|name| name == "normalize"));
        assert!(!arrow_names.iter().any(|name| name == "event"));
        assert!(!arrow_names.iter().any(|name| name == "value"));
        assert!(!arrow_names.iter().any(|name| name == "item"));
    }

    #[test]
    fn test_extracts_exported_abstract_class_declaration_and_methods() {
        let content = r#"
	export abstract class AbstractAnimal {
	  identify(): string {
	    return "animal";
	  }

	  describe(): string {
	    return this.identify();
	  }
	}
	"#;

        let (_chunks, symbols) =
            parse_file_with_symbols_internal("animal.ts", content, 30, None, None, None)
                .expect("should parse exported abstract class");

        assert!(symbols.iter().any(|symbol| {
            symbol.kind == "class_declaration" && symbol.name == "AbstractAnimal"
        }));

        let method_names: Vec<String> = symbols
            .iter()
            .filter(|symbol| symbol.kind == "method_definition")
            .map(|symbol| symbol.name.clone())
            .collect();

        assert!(method_names.iter().any(|name| name == "identify"));
        assert!(method_names.iter().any(|name| name == "describe"));
    }

    #[test]
    fn test_parse_python() {
        let content = r#"
	def greet(name: str) -> str:
    return f"Hello, {name}!"

class Greeter:
    def __init__(self, name: str):
        self.name = name

    def greet(self) -> str:
        return f"Hello, {self.name}!"
"#;

        let chunks = parse_file_internal("test.py", content, 30).unwrap();
        assert!(!chunks.is_empty());
    }

    #[test]
    fn test_parse_php_8_syntax_without_errors() {
        let content = include_str!("../../tests/fixtures/call-graph/php-8-features.php");

        assert_php_parses_without_errors(content);
    }

    #[test]
    fn test_parse_php_8_semantic_chunks_have_names() {
        let content = include_str!("../../tests/fixtures/call-graph/php-8-features.php");
        let chunks = parse_file_internal("php-8-features.php", content, 30).unwrap();

        assert!(chunks.iter().any(|chunk| {
            chunk.chunk_type == "class_declaration" && chunk.name.as_deref() == Some("Job")
        }));
        assert!(chunks.iter().any(|chunk| {
            chunk.chunk_type == "interface_declaration"
                && chunk.name.as_deref() == Some("Cacheable")
        }));
        assert!(chunks.iter().any(|chunk| {
            chunk.chunk_type == "trait_declaration" && chunk.name.as_deref() == Some("Timestamps")
        }));
        assert!(chunks.iter().any(|chunk| {
            chunk.chunk_type == "enum_declaration" && chunk.name.as_deref() == Some("Status")
        }));
        assert!(chunks.iter().any(|chunk| {
            chunk.chunk_type == "function_definition" && chunk.name.as_deref() == Some("pipeline")
        }));
    }

    #[test]
    fn test_chunk_overlap() {
        let lines: Vec<String> = (0..100)
            .map(|i| format!("line {} content here", i))
            .collect();
        let content = lines.join("\n");

        let chunks = chunk_by_lines(&content, &Language::Text, 30);

        assert!(chunks.len() >= 2, "Should have multiple chunks");

        if chunks.len() >= 2 {
            let first_end = chunks[0].end_line;
            let second_start = chunks[1].start_line;
            assert!(
                second_start <= first_end,
                "Chunks should overlap: first ends at {}, second starts at {}",
                first_end,
                second_start
            );
        }
    }

    #[test]
    fn test_chunk_by_lines_default_unchanged() {
        // The default window (30) must keep the historical 30-line chunks and 3-line
        // overlap (step 27), so existing behavior is bit-identical when the knob is
        // left at its default.
        let lines: Vec<String> = (0..100)
            .map(|i| format!("line {} content here", i))
            .collect();
        let content = lines.join("\n");

        let chunks = chunk_by_lines(&content, &Language::Text, 30);

        assert!(!chunks.is_empty(), "Should produce chunks");
        let first_span = chunks[0].end_line - chunks[0].start_line + 1;
        assert_eq!(first_span, 30, "First chunk should span 30 lines");
        if chunks.len() >= 2 {
            let step = chunks[1].start_line - chunks[0].start_line;
            assert_eq!(step, 27, "Default step should be 27 (30 - overlap 3)");
        }
    }

    #[test]
    fn test_chunk_by_lines_custom_size() {
        // A smaller opt-in window (5) must shrink both the chunk size and the
        // overlap. overlap = min(3, 5/4 = 1) = 1, so step = 5 - 1 = 4.
        let lines: Vec<String> = (0..40)
            .map(|i| format!("line {} content here", i))
            .collect();
        let content = lines.join("\n");

        let chunks = chunk_by_lines(&content, &Language::Text, 5);

        assert!(chunks.len() >= 2, "Should produce multiple small chunks");
        for chunk in &chunks {
            let span = chunk.end_line - chunk.start_line + 1;
            assert!(
                span <= 5,
                "Each chunk should span at most 5 lines, got {}",
                span
            );
        }
        if chunks.len() >= 2 {
            let step = chunks[1].start_line - chunks[0].start_line;
            assert_eq!(step, 4, "Step should be 4 (window 5 - overlap 1)");
            // Overlap of 1 line: chunk 1 starts where chunk 0 is still in range.
            assert!(
                chunks[1].start_line <= chunks[0].end_line,
                "Chunks should overlap by 1 line"
            );
        }
    }

    #[test]
    fn test_chunk_by_lines_size_one_no_overlap() {
        // A window of 1 line must not overlap itself (overlap = min(3, 0) = 0),
        // producing one chunk per non-empty line.
        let content = "a\nb\nc";
        let chunks = chunk_by_lines(content, &Language::Text, 1);

        assert_eq!(chunks.len(), 3, "One line per chunk");
        for chunk in &chunks {
            let span = chunk.end_line - chunk.start_line + 1;
            assert_eq!(span, 1, "Each chunk should span exactly 1 line");
        }
    }

    #[test]
    fn test_chunk_by_lines_zero_clamped_to_one() {
        // A window of 0 must be clamped to 1 rather than hang (step_size would otherwise
        // be 0 and the loop would never advance). Behaves like a window of 1.
        let content = "a\nb\nc";
        let chunks = chunk_by_lines(content, &Language::Text, 0);

        assert_eq!(chunks.len(), 3, "Zero window clamps to one line per chunk");
        for chunk in &chunks {
            assert_eq!(chunk.end_line - chunk.start_line + 1, 1);
        }
    }

    #[test]
    fn test_jsdoc_extraction() {
        let content = r#"
/**
 * Validates a user's email address format.
 * @param email The email to validate
 * @returns true if valid, false otherwise
 */
function validateEmail(email: string): boolean {
    return email.includes('@') && email.includes('.');
}
"#;

        let chunks = parse_file_internal("test.ts", content, 30).unwrap();
        assert!(!chunks.is_empty(), "Should have at least one chunk");

        let chunk = &chunks[0];
        assert!(
            chunk.content.contains("Validates a user's email"),
            "Chunk should include JSDoc comment: {}",
            chunk.content
        );
        assert!(
            chunk.content.contains("function validateEmail"),
            "Chunk should include function: {}",
            chunk.content
        );
    }

    #[test]
    fn test_rust_doc_comment_extraction() {
        let content = r#"
/// Calculates the factorial of a number.
/// Returns None if the input would cause overflow.
fn factorial(n: u64) -> Option<u64> {
    if n <= 1 { Some(1) } else { n.checked_mul(factorial(n - 1)?) }
}
"#;

        let chunks = parse_file_internal("test.rs", content, 30).unwrap();
        assert!(!chunks.is_empty(), "Should have at least one chunk");

        let chunk = &chunks[0];
        assert!(
            chunk.content.contains("Calculates the factorial"),
            "Chunk should include doc comment: {}",
            chunk.content
        );
    }

    #[test]
    fn test_parse_java() {
        let content = r#"
public class Calculator {
    private int value;

    public Calculator() {
        this.value = 0;
    }

    public int add(int a, int b) {
        return a + b;
    }
}

public interface Computable {
    int compute(int input);
}

public enum Operation {
    ADD, SUBTRACT, MULTIPLY, DIVIDE
}
"#;

        let chunks = parse_file_internal("Calculator.java", content, 30).unwrap();
        assert!(!chunks.is_empty(), "Should have chunks for Java");

        let has_class = chunks.iter().any(|c| c.chunk_type == "class_declaration");
        assert!(has_class, "Should find class_declaration");
    }

    #[test]
    fn test_parse_csharp() {
        let content = r#"
public class Person
{
    public string Name { get; set; }

    public Person(string name)
    {
        Name = name;
    }

    public void Greet()
    {
        Console.WriteLine($"Hello, {Name}!");
    }
}

public interface IGreeter
{
    void Greet();
}

public struct Point
{
    public int X;
    public int Y;
}
"#;

        let chunks = parse_file_internal("Person.cs", content, 30).unwrap();
        assert!(!chunks.is_empty(), "Should have chunks for C#");
    }

    #[test]
    fn test_parse_ruby() {
        let content = r#"
class Greeter
  def initialize(name)
    @name = name
  end

  def greet
    puts "Hello, #{@name}!"
  end

  def self.default_greeting
    "Hello, World!"
  end
end

module Utils
  def self.format(str)
    str.strip.downcase
  end
end
"#;

        let chunks = parse_file_internal("greeter.rb", content, 30).unwrap();
        assert!(!chunks.is_empty(), "Should have chunks for Ruby");

        let has_class = chunks.iter().any(|c| c.chunk_type == "class");
        assert!(has_class, "Should find class");
    }

    #[test]
    fn test_parse_ruby_nested_modules_yields_nested_class_symbol_and_chunk() {
        let content = r#"
module Rack
  module Protection
    class ContentSecurityPolicy
      def self.enabled?(env)
        true
      end
    end
  end
end
"#;

        let (_, symbols) =
            parse_file_with_symbols_internal("rack/protection.rb", content, 30, None, None, None)
                .expect("should parse nested Ruby modules");
        assert!(
            symbols
                .iter()
                .any(|symbol| symbol.kind == "class" && symbol.name == "ContentSecurityPolicy"),
            "Expected nested Ruby class symbol named ContentSecurityPolicy"
        );

        let chunks = parse_file_internal("rack/protection.rb", content, 30)
            .expect("should produce semantic chunks for nested Ruby class");
        assert!(
            chunks.iter().any(|chunk| {
                chunk.chunk_type == "class"
                    && chunk.name.as_deref() == Some("ContentSecurityPolicy")
            }),
            "Expected nested Ruby class chunk named ContentSecurityPolicy"
        );
    }

    #[test]
    fn test_parse_bash() {
        let content = r#"
#!/bin/bash

function greet() {
    local name=$1
    echo "Hello, $name!"
}

function add() {
    local a=$1
    local b=$2
    echo $((a + b))
}

greet "World"
"#;

        let chunks = parse_file_internal("script.sh", content, 30).unwrap();
        assert!(!chunks.is_empty(), "Should have chunks for Bash");

        let has_function = chunks.iter().any(|c| c.chunk_type == "function_definition");
        assert!(has_function, "Should find function_definition");
        let names: Vec<&str> = chunks
            .iter()
            .filter_map(|chunk| chunk.name.as_deref())
            .collect();
        assert!(names.contains(&"add"), "Should extract the C function name");
        assert!(
            names.contains(&"greet"),
            "Should preserve adjacent C functions"
        );
    }

    #[test]
    fn test_parse_c() {
        let content = r#"
#include <stdio.h>

struct Point {
    int x;
    int y;
};

enum Color {
    RED,
    GREEN,
    BLUE
};

int add(int a, int b) {
    return a + b;
}

void greet(const char* name) {
    printf("Hello, %s!\n", name);
}
"#;

        let chunks = parse_file_internal("main.c", content, 30).unwrap();
        assert!(!chunks.is_empty(), "Should have chunks for C");

        let has_function = chunks.iter().any(|c| c.chunk_type == "function_definition");
        assert!(has_function, "Should find function_definition");
    }

    #[test]
    fn test_parse_cpp() {
        let content = r#"
#include <iostream>
#include <string>

namespace Math {
    int add(int a, int b) {
        return a + b;
    }
}

class Greeter {
private:
    std::string name;

public:
    Greeter(const std::string& n) : name(n) {}

    void greet() const {
        std::cout << "Hello, " << name << "!" << std::endl;
    }
};

struct Point {
    int x;
    int y;
};

template<typename T>
T max(T a, T b) {
    return (a > b) ? a : b;
}

int main() {
    return Math::add(1, 2);
}
"#;

        let chunks = parse_file_internal("main.cpp", content, 30).unwrap();
        assert!(!chunks.is_empty(), "Should have chunks for C++");

        let has_class = chunks.iter().any(|c| c.chunk_type == "class_specifier");
        let has_namespace = chunks
            .iter()
            .any(|c| c.chunk_type == "namespace_definition");
        assert!(
            has_class || has_namespace,
            "Should find class_specifier or namespace_definition"
        );
        assert!(
            chunks
                .iter()
                .any(|chunk| chunk.name.as_deref() == Some("main")),
            "Should extract and preserve the C++ function name"
        );
    }

    #[test]
    fn test_parse_cpp_preserves_small_type_symbols() {
        let chunks =
            parse_file_internal("small.cpp", "class Tag {};\nstruct Point {};\n", 30).unwrap();

        assert!(chunks.iter().any(|chunk| {
            chunk.chunk_type == "class_specifier" && chunk.name.as_deref() == Some("Tag")
        }));
        assert!(chunks.iter().any(|chunk| {
            chunk.chunk_type == "struct_specifier" && chunk.name.as_deref() == Some("Point")
        }));
    }

    #[test]
    fn test_parse_metal_template_function_uses_template_start() {
        let content = r#"template <typename T>
inline T scaled_value(T value, constant float& scale) {
    return value * T(scale);
}
"#;

        let chunks = parse_file_internal("shader.metal", content, 30).unwrap();
        let function = chunks
            .iter()
            .find(|chunk| chunk.name.as_deref() == Some("scaled_value"))
            .expect("Metal template function should be a semantic chunk");

        assert_eq!(function.chunk_type, "function_definition");
        assert_eq!(function.start_line, 1);
        assert!(function.content.starts_with("template <typename T>"));
        assert!(!chunks
            .iter()
            .any(|chunk| chunk.chunk_type == "template_declaration"));
    }

    #[test]
    fn test_parse_toml() {
        let content = r#"
# This is a TOML configuration file

[package]
name = "my-project"
version = "1.0.0"
edition = "2021"

[dependencies]
serde = { version = "1.0", features = ["derive"] }
tokio = "1.0"

[[bin]]
name = "my-app"
path = "src/main.rs"

[profile.release]
lto = true
opt-level = 3
"#;

        let chunks = parse_file_internal("Cargo.toml", content, 30).unwrap();
        assert!(!chunks.is_empty(), "Should have chunks for TOML");

        let has_table = chunks.iter().any(|c| c.chunk_type == "table");
        let has_table_array = chunks.iter().any(|c| c.chunk_type == "table_array_element");
        assert!(
            has_table || has_table_array,
            "Should find table or table_array_element"
        );
    }

    #[test]
    fn test_parse_yaml() {
        let content = r#"
# Kubernetes deployment config
apiVersion: apps/v1
kind: Deployment
metadata:
  name: my-app
  labels:
    app: my-app
spec:
  replicas: 3
  selector:
    matchLabels:
      app: my-app
  template:
    metadata:
      labels:
        app: my-app
    spec:
      containers:
        - name: my-app
          image: my-app:latest
          ports:
            - containerPort: 8080
"#;

        let chunks = parse_file_internal("deployment.yaml", content, 30).unwrap();
        assert!(!chunks.is_empty(), "Should have chunks for YAML");
    }

    #[test]
    fn test_parse_markdown_fallback() {
        let content = r#"
# My Project

This is a **markdown** file with various content.

## Installation

```bash
npm install my-project
```

## Usage

Here's how to use the library:

```typescript
import { myFunction } from 'my-project';
myFunction();
```

## Contributing

Please read CONTRIBUTING.md for details.
"#;

        let chunks = parse_file_internal("README.md", content, 30).unwrap();
        // Markdown falls back to line-based chunking
        assert!(!chunks.is_empty(), "Should have chunks for Markdown");
        // Should be block type since we use line-based chunking
        let has_block = chunks.iter().any(|c| c.chunk_type == "block");
        assert!(has_block, "Markdown should use block chunking");
    }

    #[test]
    fn test_parse_apex() {
        let content = r#"
public with sharing class AccountService {
    public AccountService() {}

    public static Account createAccount(String name) {
        Account a = new Account(Name = name);
        insert a;
        return a;
    }

    public Integer countActive() {
        return [SELECT COUNT() FROM Account WHERE Active__c = TRUE];
    }
}
"#;

        let chunks = parse_file_internal("AccountService.cls", content, 30).unwrap();
        assert!(!chunks.is_empty(), "Should have chunks for Apex");

        let has_class = chunks.iter().any(|c| c.chunk_type == "class_declaration");
        assert!(has_class, "Should find class_declaration");
    }

    #[test]
    fn test_parse_apex_trigger() {
        let content = r#"
trigger AccountTrigger on Account (before insert, before update, after delete) {
    for (Account a : Trigger.new) {
        a.Description = 'Updated by trigger';
    }
}
"#;

        let chunks = parse_file_internal("AccountTrigger.trigger", content, 30).unwrap();
        assert!(!chunks.is_empty(), "Should have chunks for Apex trigger");

        let has_trigger = chunks.iter().any(|c| c.chunk_type == "trigger_declaration");
        assert!(has_trigger, "Should find trigger_declaration");
    }

    #[test]
    fn test_parse_gdscript() {
        let content = r#"
extends Node

class_name Player

signal health_changed(new_health)

const MAX_HEALTH := 100

enum State { IDLE, RUNNING, JUMPING }

# Initialises the player on scene-enter.
func _ready() -> void:
    print("ready")

func take_damage(amount: int) -> void:
    health -= amount
    health_changed.emit(health)

class InnerThing:
    func do_thing() -> void:
        pass
"#;

        let chunks = parse_file_internal("player.gd", content, 30).unwrap();
        assert!(!chunks.is_empty(), "Should have chunks for GDScript");

        let chunk_types: Vec<&str> = chunks.iter().map(|c| c.chunk_type.as_str()).collect();
        assert!(
            chunk_types.contains(&"function_definition"),
            "Should find function_definition. Got: {:?}",
            chunk_types
        );
        assert!(
            chunk_types.contains(&"class_definition"),
            "Should find class_definition (InnerThing). Got: {:?}",
            chunk_types
        );

        // Leading `#` comment should attach to _ready.
        let ready = chunks
            .iter()
            .find(|c| c.chunk_type == "function_definition" && c.content.contains("_ready"));
        assert!(ready.is_some(), "Should find _ready chunk");
        assert!(
            ready.unwrap().content.contains("Initialises the player"),
            "GDScript leading # comment should attach to its function: {}",
            ready.unwrap().content
        );

        // Language label is consistent.
        assert!(chunks.iter().all(|c| c.language == "gdscript"));
    }

    #[test]
    fn test_apex_doc_comment_extraction() {
        let content = r#"
/**
 * Service for managing Account records.
 * Used by Aura controllers and batch jobs.
 */
public class AccountService {
    public void doWork() {}
}
"#;

        let chunks = parse_file_internal("AccountService.cls", content, 30).unwrap();
        let class_chunk = chunks.iter().find(|c| c.chunk_type == "class_declaration");
        assert!(class_chunk.is_some(), "Should find class_declaration");
        assert!(
            class_chunk
                .unwrap()
                .content
                .contains("Service for managing Account"),
            "Class chunk should include leading block comment: {}",
            class_chunk.unwrap().content
        );
    }
}
