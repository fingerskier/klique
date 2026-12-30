# Klique

A local-first filesystem knowledge graph for developers and their agents. One watcher owns a libSQL index per machine. The CLI, terminal dashboard, browser GUI and MCP clients query that index even when offline.

## Start locally

Use Node.js 22 or newer and npm. No account, model download or network connection is needed after dependency installation in default mode.

Run directly with `npx`:

```sh
npx klique add .
npx klique watch
npx klique gui
```

Or install from source:

```sh
git clone https://github.com/fingerskier/klique.git
cd klique
npm ci
npm test
node cli.js install
klique add .
klique watch
```

Replace the sample directories with existing directories you trust. `node cli.js install` writes a standalone wrapper to `~/.local/bin/klique` (override with `KLIQUE_BIN_DIR` or a target directory argument) pinned to the current Node binary, so `klique` keeps working in directories where version managers like `mise` or `nvm` switch Node versions. Remove it with `klique uninstall`. You can also run directly via `npx klique <cmd>`, `npx github:fingerskier/klique <cmd>`, or `node cli.js` in the checkout. In another terminal try

```sh
klique status
klique search createSourceFile
klique neighbors name:createSourceFile
klique neighbors package:typescript
klique tui
klique gui
```

Use arrows to select a local root, Space to pause or resume, R to request reconciliation and sync, Q to close the dashboard. Pause retains the index and takes effect after in-flight work. The dashboard shows the last reported watcher activity, which can be stale after a crash. Add roots at any time. Ctrl+C stops the foreground watcher.

| Command | Effect |
| --- | --- |
| `add [--force] DIR...` | Register or resume canonical local paths (rejects overlapping roots unless `--force`) |
| `remove TARGET...` | Unregister roots by path, ID or unique name, removing indexed files/edges and queueing sync tombstones |
| `install [--force] [DIR]` | Install a version-independent `klique` launcher into `~/.local/bin` (or `DIR` / `KLIQUE_BIN_DIR`) |
| `uninstall [--force] [DIR]` | Remove the installed `klique` launcher |
| `watch` | Initial scan, live updates, debounced entity/relationship inference, reconciliation every two minutes, optional sync |
| `request` | Ask the current watcher for a full pass and inference |
| `scan` / `sync` / `infer [--full]` | One-shot scan, sync, or entity/relationship inference with the watcher stopped |
| `status` / `tui` | Inspect counts, project names, entities, local paths, peers and queued changes |
| `gui [--port PORT] [--host HOST] [--no-open]` | Launch and open the local browser GUI for project CRUD and zoomable knowledge graph exploration (alias: `ui`) |
| `search QUERY` | Ranked results as JSON |
| `neighbors [--extracted-only] [--min-confidence N] ID` | One-hop traversal of extracted and inferred edges (including `entity:*` nodes) with evidence |
| `entities [QUERY]` | List resolved cross-repository package and symbol entities |
| `mcp` | Read-only stdio tools (`search`, `neighbors`, `status`) for an agent |

State lives under `~/.klique`. Set `KLIQUE_HOME` consistently across processes to isolate workspaces. A second writer is rejected. Files, outgoing edges and the durable pending queue change in the same local transaction. Pending counts show unsent files even with sync disabled.

## What gets indexed

- Hidden and ignored paths, Git internals, installed dependencies and build output are included. The running instance skips its own state directory and does not descend through symlinks. Roots are named `<org>/<repo>` (or `<org>/<repo>/<subpath>` for subdirectories) from their Git `origin` remote when available, falling back to their canonical path otherwise. Overlapping roots are rejected by default (`--force` overrides).
- Each file has a root-scoped ID and directory membership. JS/TS syntax trees yield definitions, name-based call references and imports. A name match can conflate distinct functions. Relative imports lead to module nodes with candidate files, without compiler-level resolution. Package manifests link providers and dependencies. Markdown supplies headings and local links. Git HEAD and loose refs point to refs and commits. Packed history is not unpacked.
- Follow a returned file ID with `klique neighbors 'file:ROOT_UUID/path/to/file.ts'`. Follow either endpoint to continue. Line numbers are one-based where available, zero otherwise. Extraction keeps the first occurrence per relationship and target, up to 256 edges and a 40 KB edge budget per file. Neighbor queries return up to 200 stored edges plus resolution candidates.
- Text extraction covers UTF-8 files up to 512 KiB without NULs. Larger files, symlinks and common sensitive names such as .env, .npmrc and .git/config receive metadata only. Small binaries also get a digest. These heuristics cannot guarantee secret detection. Errors go to stderr. An unreadable file can retain its previous record until a successful scan.
- Files are classified by path role (`source`, `dependency`, `generated`, `vcs`) and extension type. Local deterministic entity resolution links unambiguous `source` packages (`entity:package:<name>`) and exported symbols (`entity:symbol:<pkg>#<name>`) across repositories while ignoring `node_modules` copies and leaving multi-project collisions unresolved.
- Typed inferred relationships (`uses_package`, `uses_entity`, `implements`, `extends`, `documents`, `related_to`) are stored separately from extracted facts with `confidence`, `method`, `version` and inspectable `evidence` (`file`, `line`, `reason`). Semantic embedding links (`documents` / `related_to`) run incrementally on `source` files when a learned embedding model is configured, deduplicating identical checkouts by `(project, path, hash)`. Filter or exclude inferred edges via `neighbors --extracted-only` / `--min-confidence` (or `includeInferred` / `minConfidence` in MCP).

## Semantic search

Default hash-v1 vectors are 256-dimensional signed token hashes. They work offline for lexical similarity and can collide. For learned embeddings, start a local Ollama server and run

```sh
ollama pull nomic-embed-text
export KLIQUE_MODEL=nomic-embed-text
klique watch
```

Set the same model for search, MCP and all peers. A model change causes active local roots to reindex. The watcher sends the relative path and opening text (up to 6,000 characters combined) to the loopback Ollama API, one file at a time. Large dependency trees can take a long time. Keep the model available. Scores only compare matching model names and dimensions. Exact matches still work across models.

## Sync between machines

Use a dedicated, trusted Turso libSQL database. Each machine needs its own local state directory. Set these variables in the **watcher** environment on each machine, keeping the token outside your checkout.

```sh
export TURSO_DATABASE_URL='libsql://YOUR-DATABASE.turso.io'
export TURSO_AUTH_TOKEN='YOUR-WRITE-TOKEN'
klique watch
```

A peer with no registered roots can simply run watch and receive the graph. Search and MCP read locally and need no token. To simulate a hub on a single host, use a shared absolute `file:/tmp/klique-hub.db` URL outside watched trees and two different KLIQUE_HOME values.

Klique implements application-level replication. Each registered root has a random UUID and exactly one owner. The same checkout on two machines produces two distinguishable graphs. Never clone an active state directory onto a second writer. Local paths and pause settings stay local. The hub table `klique_v1` keeps the latest snapshot per file ID, with increasing sequence numbers and retained deletion markers. Peers pull by cursor and skip their own roots. Retries replace snapshots. Offline edits coalesce by ID. Use a fresh state directory when switching databases or rebuilding a reset hub.

**Review the data boundary before enabling sync.** Relative filenames, timestamps, sizes, hashes, graph labels (including headings and symbol names), edges and vectors leave the machine. Klique does not transfer raw file bodies or modify peer working trees. Derived data can reveal private information. All peers trust the hub and can read the shared index. Avoid watching sensitive directories, other Klique state folders, or a local hub file. Pausing a root does not retract synced records.

## Run continuously on Linux

Edit [klique.service](klique.service) to match the absolute Node and checkout paths. Optionally put the environment settings above in `~/.config/klique/env` as KEY=value lines without export, readable only by your user. Register roots under the same KLIQUE_HOME first.

```sh
mkdir -p ~/.config/systemd/user
cp klique.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now klique.service
journalctl --user -u klique.service -f
```

The user service runs during your user session. For startup at boot without login, enable user lingering if appropriate for your machine. Other platforms can supervise the same foreground command.

## Browser GUI

Run `klique gui` (or `klique ui`) to start and open the offline-first local web UI (bound to `127.0.0.1:4173` by default; override with `--port` or `KLIQUE_UI_PORT`, pass `--no-open` to skip launching the browser):

- **Project CRUD:** Add roots (with a folder browser and overlap validation), pause/resume watching, refresh git project names, trigger scan/inference, and remove roots.
- **Two-level zoomable graph:** Starts at the high-level project graph with aggregated cross-project relationships. Double-click or scroll-zoom into any project to explore its entities, source files, and external boundary nodes; scroll-zoom out or press `Esc` to return.
- **Color-coded types & evidence inspector:** Distinct colors and shapes for package entities, symbol entities, code, docs, manifests, artifacts, and solid extracted vs. dashed confidence-scaled inferred edges. Filter by node type, `--extracted-only`, and confidence threshold, and click any node or edge to inspect traceable file/line evidence or expand `+1 hop`.

## MCP

Add the following entry to a client that supports stdio. Use absolute paths and add an env object if you use custom KLIQUE_HOME or KLIQUE_MODEL values.

```json
{
  "mcpServers": {
    "klique": {
      "command": "npx",
      "args": ["-y", "klique", "mcp"]
    }
  }
}
```

The tools are `search({query, limit?})`, `neighbors({id, includeInferred?, minConfidence?})` and `status({})`. Only connect trusted clients. They can see local root paths and indexed metadata. Treat file-derived labels as untrusted data.

## Testing

`npm test` creates temporary workspaces, exercises live filesystem events and a real stdio MCP client, and syncs two stores via a local libSQL hub. Ollama transport is stubbed. Hosted Turso and real model inference require separate integration testing.
