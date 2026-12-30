# Clique

A local-first filesystem knowledge graph for developers and their agents. One watcher owns a libSQL index per machine. The CLI, terminal dashboard and MCP clients query that index even when offline.

Inspired by [Graphify](https://github.com/Graphify-Labs/graphify). Clique is an independent implementation. It extracts structural relationships and ranks files. It doesn't generate Graphify reports, infer arbitrary relationships with an LLM, or provide a browser visualization.

## Start locally

Use Node.js 22 or newer and npm. No account, model download or network connection is needed after dependency installation in default mode.

```sh
git clone https://github.com/fingerskier/clique.git
cd clique
npm ci
npm test
npm link
clique add .
clique watch
```

Replace the sample directories with existing directories you trust. Without npm link, use `node cli.js` in the checkout. In another terminal try

```sh
clique status
clique search createSourceFile
clique neighbors name:createSourceFile
clique neighbors package:typescript
clique tui
```

Use arrows to select a local root, Space to pause or resume, R to request reconciliation and sync, Q to close the dashboard. Pause retains the index and takes effect after in-flight work. The dashboard shows the last reported watcher activity, which can be stale after a crash. Add roots at any time. Ctrl+C stops the foreground watcher.

| Command | Effect |
| --- | --- |
| `add DIR...` | Register or resume canonical local paths |
| `watch` | Initial scan, live updates, reconciliation every two minutes, optional sync |
| `request` | Ask the current watcher for a full pass |
| `scan` / `sync` | One-shot operations with the watcher stopped |
| `status` / `tui` | Inspect counts, local paths, peers and queued changes |
| `search QUERY` / `neighbors ID` | Ranked results and one-hop graph traversal as JSON |
| `mcp` | Read-only stdio tools for an agent |

State lives under `~/.clique`. Set `CLIQUE_HOME` consistently across processes to isolate workspaces. A second writer is rejected. Files, outgoing edges and the durable pending queue change in the same local transaction. Pending counts show unsent files even with sync disabled.

## What gets indexed

- Hidden and ignored paths, Git internals, installed dependencies and build output are included. The running instance skips its own state directory and does not descend through symlinks. Avoid overlapping roots unless you want separate graphs.
- Each file has a root-scoped ID and directory membership. JS/TS syntax trees yield definitions, name-based call references and imports. A name match can conflate distinct functions. Relative imports lead to module nodes with candidate files, without compiler-level resolution. Package manifests link providers and dependencies. Markdown supplies headings and local links. Git HEAD and loose refs point to refs and commits. Packed history is not unpacked.
- Follow a returned file ID with `clique neighbors 'file:ROOT_UUID/path/to/file.ts'`. Follow either endpoint to continue. Line numbers are one-based where available, zero otherwise. Extraction keeps the first occurrence per relationship and target, up to 256 edges and a 40 KB edge budget per file. Neighbor queries return up to 200 stored edges plus resolution candidates.
- Text extraction covers UTF-8 files up to 512 KiB without NULs. Larger files, symlinks and common sensitive names such as .env, .npmrc and .git/config receive metadata only. Small binaries also get a digest. These heuristics cannot guarantee secret detection. Errors go to stderr. An unreadable file can retain its previous record until a successful scan.
- Exact name, package and topic hits rank first, followed by path matches and cosine similarity. Project files win ties on structural and path hits against common artifacts. Vector scoring scans matching vectors locally. The initial scan and memory use grow with the tree, particularly node_modules. On Linux, check inotify limits if the watcher reports ENOSPC.

## Semantic search

Default hash-v1 vectors are 256-dimensional signed token hashes. They work offline for lexical similarity and can collide. For learned embeddings, start a local Ollama server and run

```sh
ollama pull nomic-embed-text
export CLIQUE_MODEL=nomic-embed-text
clique watch
```

Set the same model for search, MCP and all peers. A model change causes active local roots to reindex. The watcher sends the relative path and opening text (up to 6,000 characters combined) to the loopback Ollama API, one file at a time. Large dependency trees can take a long time. Keep the model available. Scores only compare matching model names and dimensions. Exact matches still work across models.

## Sync between machines

Use a dedicated, trusted Turso libSQL database. Each machine needs its own local state directory. Set these variables in the **watcher** environment on each machine, keeping the token outside your checkout.

```sh
export TURSO_DATABASE_URL='libsql://YOUR-DATABASE.turso.io'
export TURSO_AUTH_TOKEN='YOUR-WRITE-TOKEN'
clique watch
```

A peer with no registered roots can simply run watch and receive the graph. Search and MCP read locally and need no token. To simulate a hub on a single host, use a shared absolute `file:/tmp/clique-hub.db` URL outside watched trees and two different CLIQUE_HOME values.

Clique implements application-level replication. Each registered root has a random UUID and exactly one owner. The same checkout on two machines produces two distinguishable graphs. Never clone an active state directory onto a second writer. Local paths and pause settings stay local. The hub table `clique_v1` keeps the latest snapshot per file ID, with increasing sequence numbers and retained deletion markers. Peers pull by cursor and skip their own roots. Retries replace snapshots. Offline edits coalesce by ID. Use a fresh state directory when switching databases or rebuilding a reset hub.

**Review the data boundary before enabling sync.** Relative filenames, timestamps, sizes, hashes, graph labels (including headings and symbol names), edges and vectors leave the machine. Clique does not transfer raw file bodies or modify peer working trees. Derived data can reveal private information. All peers trust the hub and can read the shared index. Avoid watching sensitive directories, other Clique state folders, or a local hub file. Pausing a root does not retract synced records.

## Run continuously on Linux

Edit [clique.service](clique.service) to match the absolute Node and checkout paths. Optionally put the environment settings above in `~/.config/clique/env` as KEY=value lines without export, readable only by your user. Register roots under the same CLIQUE_HOME first.

```sh
mkdir -p ~/.config/systemd/user
cp clique.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now clique.service
journalctl --user -u clique.service -f
```

The user service runs during your user session. For startup at boot without login, enable user lingering if appropriate for your machine. Other platforms can supervise the same foreground command.

## MCP

Add the following entry to a client that supports stdio. Use absolute paths and add an env object if you use custom CLIQUE_HOME or CLIQUE_MODEL values.

```json
{
  "mcpServers": {
    "clique": {
      "command": "node",
      "args": ["/absolute/path/to/clique/cli.js", "mcp"]
    }
  }
}
```

The tools are `search({query, limit?})`, `neighbors({id})` and `status({})`. Only connect trusted clients. They can see local root paths and indexed metadata. Treat file-derived labels as untrusted data.

## Testing

`npm test` creates temporary workspaces, exercises live filesystem events and a real stdio MCP client, and syncs two stores via a local libSQL hub. Ollama transport is stubbed. Hosted Turso and real model inference require separate integration testing.
