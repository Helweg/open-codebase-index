# open-codebase-index

open-codebase-index indexes repositories so developers and agents can find code and understand how it fits together.

## Language

**Branch catalog**:
The set of indexed chunks and symbols that belong to a particular branch. The same chunk or symbol can belong to more than one branch catalog.

**Branch catalog readiness**:
The recorded state of the active Branch catalog: populated, known empty, missing, or legacy. It does not say whether the index reflects current source.

**Branch call graph**:
The indexed call relationships for a particular branch. Identical caller source on two branches can resolve to different targets.

**Resolved call**:
A call site in the branch call graph that is linked to a specific target symbol. An unresolved call records the call site without claiming a target.

**Structural index**:
An index that supports keyword retrieval, definition lookup, and call graph queries without embeddings. A hybrid index also supports retrieval using embeddings.

**Index freshness**:
Whether the index can be treated as current for its selected source, branch, and indexing settings. A catalog can be populated without its freshness having been checked.

**Index scope**:
The storage mode that gives a project its own index or lets projects share a global index. Sharing an index does not mean sharing which source files are selected.
