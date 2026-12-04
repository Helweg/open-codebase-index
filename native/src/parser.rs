use crate::markup::extract_markup_chunks;
use crate::types::Language;
use crate::{
    CodeChunk, FileInput, ModuleSyntaxData, ParsedFile, ParsedSymbol, TestContainerData,
    TestSyntaxData,
};
use anyhow::{anyhow, Context, Result};
use rayon::prelude::*;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{LazyLock, Mutex};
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
    header_last_fragment: usize,
    fragments: std::ops::Range<usize>,
    whole_input: bool,
}

#[derive(Default)]
struct FunctionProvenance {
    wrappers: Vec<FunctionWrapper>,
    final_chunk_indices: Vec<usize>,
    require_complete_syntax: bool,
}

pub(crate) fn function_wrapper_chunk_proofs(
    file_path: &str,
    content: &str,
    require_complete_syntax: bool,
    require_whole_input: bool,
    line_offset: u32,
) -> Result<Vec<crate::FunctionWrapperChunkProof>> {
    let mut provenance = FunctionProvenance {
        require_complete_syntax,
        ..Default::default()
    };
    // The line-window setting only affects text fallback, which cannot emit wrappers.
    let chunks = parse_file_chunks(
        file_path,
        content,
        crate::DEFAULT_LINES_PER_CHUNK as usize,
        Some(&mut provenance),
    )?;
    if provenance.wrappers.is_empty() {
        return Ok(Vec::new());
    }
    // Each emitted fragment maps to its final chunk, even when a nested
    // declaration and a split continuation have identical coordinates.
    let FunctionProvenance {
        wrappers,
        final_chunk_indices,
        ..
    } = provenance;
    Ok(wrappers
        .into_iter()
        .filter(|wrapper| !require_whole_input || wrapper.whole_input)
        .map(|wrapper| {
            let first = final_chunk_indices[wrapper.fragments.start];
            let last = final_chunk_indices[wrapper.fragments.end - 1];
            let header_index = final_chunk_indices[wrapper.header_last_fragment];
            // Merging maps a contiguous emitted span to a contiguous final span.
            let chunk_keys = chunks[first..=last]
                .iter()
                .map(|chunk| {
                    format!(
                        "{}:{}:{}:{}",
                        chunk.chunk_type,
                        chunk.start_line + line_offset,
                        chunk.end_line + line_offset,
                        crate::hasher::xxhash_content(&chunk.content),
                    )
                })
                .collect();
            crate::FunctionWrapperChunkProof {
                header_count: (header_index - first + 1) as u32,
                chunk_keys,
            }
        })
        .collect())
}

struct VerifiedFragment<'a> {
    chunk: &'a crate::PersistedFunctionChunk,
    lines: Vec<&'a str>,
}

impl VerifiedFragment<'_> {
    fn key(&self) -> String {
        let chunk = self.chunk;
        format!(
            "{}:{}:{}:{}",
            chunk.kind, chunk.start_line, chunk.end_line, chunk.hash
        )
    }
}

pub(crate) fn persisted_function_wrapper_chunk_keys(
    file_path: &str,
    chunks: &[crate::PersistedFunctionChunk],
) -> Result<Vec<String>> {
    let fragments: Vec<_> = chunks
        .iter()
        .filter_map(|chunk| {
            let lines: Vec<_> = chunk.source.split('\n').collect();
            if chunk.start_line == 0
                || chunk.end_line.checked_sub(chunk.start_line)? as usize + 1 != lines.len()
                || crate::hasher::xxhash_content(&chunk.source) != chunk.hash
            {
                return None;
            }
            Some(VerifiedFragment { chunk, lines })
        })
        .collect();
    let mut by_start = HashMap::<_, Vec<_>>::new();
    let mut by_end = HashMap::<_, Vec<_>>::new();
    for (index, fragment) in fragments.iter().enumerate() {
        by_start
            .entry(fragment.chunk.start_line)
            .or_default()
            .push(index);
        by_end
            .entry(fragment.chunk.end_line)
            .or_default()
            .push(index);
    }
    let mut keys = Vec::new();
    'anchors: for (index, first) in fragments.iter().enumerate() {
        let chunk = first.chunk;
        if !matches!(
            chunk.kind.as_str(),
            "export_statement" | "decorated_definition"
        ) {
            continue;
        }
        // A noninitial window begins at column zero, at least one stride
        // into the file, and includes at least one line after the overlap.
        // A branch-owned sibling ending on this line can also contradict a
        // column-zero start: its last bytes must occur in that full first line.
        let anchored = chunk.start_line <= SPLIT_STEP_LINES as u32
            || first.lines.len() <= OVERLAP_LINES
            || by_end.get(&chunk.start_line).is_some_and(|siblings| {
                siblings.iter().any(|&sibling| {
                    let preceding = &fragments[sibling];
                    preceding.chunk.start_line < chunk.start_line
                        && preceding.lines.last().is_some_and(|tail| {
                            let tail = tail.trim_end_matches('\r');
                            !tail.is_empty() && !first.lines[0].contains(tail)
                        })
                })
            });
        if !anchored {
            continue;
        }
        let first_key = first.key();
        let line_offset = chunk.start_line - 1;
        let standalone =
            function_wrapper_chunk_proofs(file_path, &chunk.source, true, true, line_offset)?;
        if standalone
            .iter()
            .any(|proof| proof.chunk_keys == [first_key.as_str()])
        {
            keys.push(first_key);
            continue;
        }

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
            let mut matching = options.iter().copied().filter(|&next| {
                let next = &fragments[next];
                next.chunk.kind == chunk.kind
                    && next.chunk.name == chunk.name
                    && (OVERLAP_LINES + 1..=SPLIT_WINDOW_LINES).contains(&next.lines.len())
                    && window.lines[SPLIT_STEP_LINES..] == next.lines[..OVERLAP_LINES]
            });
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
        let mut source = chunk.source.clone();
        let mut expected = Vec::with_capacity(rest.len() + 1);
        expected.push(first_key);
        for next in rest {
            let next = &fragments[next];
            for line in &next.lines[OVERLAP_LINES..] {
                source.push('\n');
                source.push_str(line);
            }
            expected.push(next.key());
        }
        // Overlap is only a way to recover bytes. Admission requires a
        // complete declaration in those bytes that re-emits every exact row.
        if function_wrapper_chunk_proofs(file_path, &source, true, true, line_offset)?
            .iter()
            .any(|proof| proof.chunk_keys == expected)
        {
            keys.extend(expected);
        }
    }
    Ok(keys)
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
                        // Check the original fragments before merging can blur
                        // their source bounds or hide a gap in a split header.
                        let mut covered = (start_line, start_col);
                        for (offset, fragment) in chunks[first..].iter().enumerate() {
                            if (fragment.start_line, fragment.start_col) > covered {
                                break;
                            }
                            covered = (fragment.end_line, fragment.end_col);
                            if covered >= header_end {
                                wrappers.push(FunctionWrapper {
                                    header_last_fragment: first + offset,
                                    fragments: first..chunks.len(),
                                    whole_input: start_byte == 0 && end_byte == source.len(),
                                });
                                break;
                            }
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
