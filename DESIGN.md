# MeetSync Architecture & Module Contracts

## 1. Repository Purpose & Principles
MeetSync is a team-shared GitHub Monorepo for:
- **Meeting Minutes** (`meetings/`): structured minutes distilled from a dedicated QQ group (`项目群`) via local SnowLuma (OneBot v11).
- **Cross-Meeting TODO Ledger** (`todos/`): evolving TODO entities linked to meetings and personal Yuque research notes.
- **Yuque Notes Full Offline Mirror** (`notes/`): text (Markdown), localized images, and exported whiteboard diagrams (SVG / 2x PNG).
- **Interactive HTML Artifacts** (`artifacts/html/`): SingleFile self-contained offline HTML snapshots + static `preview.png` screenshots for GitHub web viewing.
- **Raw Snapshots** (`raw/`): deterministic raw QQ sessions and Yuque note JSON snapshots so AI summarization can be re-run safely.
- **Local Console & Engine** (`tools/`): Node.js 24+ TypeScript app providing a two-stage workflow:
  1. **Button 1 (`Sync Raw Data`)**: deterministic, idempotent, zero-LLM sync of SnowLuma QQ messages + Yuque Notes + HTML archiving.
  2. **Button 2 (`AI Organize & Link`)**: `git pull --rebase` safety check -> DeepSeek API structured organization of meetings, TODOs, note<->TODO semantic links, and root `README.md` + `todos/BOARD.md` refresh -> draft diff review -> safe `Commit & Push`.

## 2. Hard Safety & Compatibility Rules
- **Runtime**: Node.js 24+ (ESM, `"type": "module"`). Use Node's built-in `node:sqlite` (`DatabaseSync`) so there are zero native C++ build dependencies on Windows.
- **Path Normalization**: All links written into Markdown files MUST use forward slashes (`/`) even on Windows.
- **Privacy / Secrets Isolation**:
  - `.local/` (containing `buffer.db` and `yuque-profile/`) and `tools/.env` are strictly `.gitignore`d and NEVER committed.
  - Pre-push safety checks MUST block committing `.local/`, `.env`, secrets/tokens, or oversized files (> 25 MB warning / > 50 MB hard block).
- **Offline Testing**: All unit tests MUST run cleanly offline with mocks (`pnpm test` inside `tools/`).

## 3. Code Layout (`tools/src/`)
```text
tools/
├── tsconfig.json
├── vitest.config.ts
├── start.bat
├── web/                            # Static local Web Console SPA served by Express
│   ├── index.html
│   ├── styles.css
│   └── app.js
└── src/
    ├── core/                       # Step 1 (Shared Core Scaffold)
    │   ├── types.ts                # Shared domain types & interfaces
    │   ├── config.ts               # Env loader & repo path resolver
    │   ├── db.ts                   # SQLite (.local/buffer.db) wrapper via node:sqlite
    │   ├── markdown.ts             # Frontmatter read/write, POSIX relative path helpers
    │   └── board.ts                # Regenerates todos/BOARD.md and root README.md markers
    ├── sync/
    │   ├── qq/                     # Step 2A (SnowLuma OneBot v11)
    │   │   ├── client.ts           # OneBot HTTP + WS client (get_status, get_group_list, get_group_msg_history)
    │   │   ├── collector.ts        # Background WS listener writing to SQLite buffer
    │   │   └── sessionizer.ts      # Backfill + dedup + date/gap-based session splitting -> raw/qq/*.json
    │   └── yuque/                  # Step 2B (Yuque Notes + HTML Archiver)
    │       ├── browser.ts          # Persistent Playwright context (.local/yuque-profile/) + login check
    │       ├── mirror.ts           # Incremental Yuque notes fetch -> notes/<dir>/index.md + assets/ + whiteboards
    │       └── html-archiver.ts    # SingleFile offline HTML bundler + preview.png screenshot -> artifacts/html/<slug>/
    ├── ai/                         # Step 2C (DeepSeek Pipeline + Git Guard)
    │   ├── deepseek.ts             # OpenAI-compatible DeepSeek client with Zod structured output parsing
    │   ├── organizer.ts            # Reads unprocessed raw/qq + todos/ + notes/ -> updates meetings/, todos/, notes/ links, boards
    │   └── git-guard.ts            # git pull --rebase, diff preview, pre-push secret/size guard, commit & push
    └── server/                     # Step 3 (Express API + Console Server)
        ├── index.ts                # Starts background QQ collector + Express HTTP server
        └── routes.ts               # REST endpoints for status, sync-raw, ai-organize, git diff/commit/push, artifact browsing
```

## 4. Core Shared Data Contracts (`tools/src/core/types.ts`)
- `QQMessageRecord`: `{ messageId: string; groupId: string; senderId: string; senderName: string; timestamp: number; text: string; rawSegments: unknown[]; }`
- `MeetingSessionRaw`: `{ sessionId: string; date: string; index: number; groupId: string; groupName: string; startedAt: string; endedAt: string; messageCount: number; messages: QQMessageRecord[]; processed: boolean; }`
- `TodoStatus`: `'todo' | 'in_progress' | 'blocked' | 'done'`
- `TodoItem`: `{ id: string; title: string; status: TodoStatus; owners: string[]; sourceMeetings: string[]; relatedNotes: string[]; htmlArtifacts: string[]; updatedAt: string; body: string; filePath: string; }`
- `YuqueNoteRecord`: `{ noteId: string; title: string; tags: string[]; createdAt: string; updatedAt: string; sourceUrl: string; localDir: string; markdownPath: string; assets: string[]; whiteboards: string[]; htmlLinks: string[]; relatedTodos: string[]; contentHash: string; }`
- `HtmlArtifactMeta`: `{ slug: string; sourceUrl: string; title: string; capturedAt: string; sourceNoteIds: string[]; indexPath: string; previewPath: string; publicUrl?: string; sizeBytes: number; hasDynamicApiWarning?: boolean; }`
- `SyncRawResult`: `{ startedAt: string; finishedAt: string; qq: { online: boolean; groupId?: string; backfilledCount: number; newSessions: string[]; warning?: string; }; yuque: { loggedIn: boolean; syncedNotes: number; skippedNotes: number; whiteboardsExported: number; htmlArchived: number; warning?: string; }; }`
- `AiOrganizeResult`: `{ startedAt: string; finishedAt: string; processedSessions: string[]; meetingsWritten: string[]; todosCreated: string[]; todosUpdated: string[]; notesLinked: string[]; gitDiffStat: string; warnings: string[]; }`
