export interface QQMessageRecord {
  messageId: string;
  groupId: string;
  senderId: string;
  senderName: string;
  timestamp: number;
  text: string;
  rawSegments: unknown[];
}

export interface MeetingSessionRaw {
  sessionId: string;
  date: string;
  index: number;
  groupId: string;
  groupName: string;
  startedAt: string;
  endedAt: string;
  messageCount: number;
  messages: QQMessageRecord[];
  processed: boolean;
}

export type TodoStatus = 'todo' | 'in_progress' | 'blocked' | 'done';

export interface TodoItem {
  id: string;
  title: string;
  status: TodoStatus;
  owners: string[];
  sourceMeetings: string[];
  relatedNotes: string[];
  htmlArtifacts: string[];
  updatedAt: string;
  body: string;
  filePath: string;
}

export interface YuqueNoteRecord {
  noteId: string;
  title: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  sourceUrl: string;
  localDir: string;
  markdownPath: string;
  assets: string[];
  whiteboards: string[];
  htmlLinks: string[];
  relatedTodos: string[];
  contentHash: string;
}

export interface HtmlArtifactMeta {
  slug: string;
  sourceUrl: string;
  title: string;
  capturedAt: string;
  sourceNoteIds: string[];
  indexPath: string;
  previewPath: string;
  publicUrl?: string;
  sizeBytes: number;
  hasDynamicApiWarning?: boolean;
}

export interface SyncRawResult {
  startedAt: string;
  finishedAt: string;
  qq: {
    online: boolean;
    groupId?: string;
    backfilledCount: number;
    newSessions: string[];
    warning?: string;
  };
  yuque: {
    loggedIn: boolean;
    syncedNotes: number;
    skippedNotes: number;
    whiteboardsExported: number;
    htmlArchived: number;
    warning?: string;
  };
}

export interface AiOrganizeResult {
  startedAt: string;
  finishedAt: string;
  processedSessions: string[];
  meetingsWritten: string[];
  todosCreated: string[];
  todosUpdated: string[];
  notesLinked: string[];
  gitDiffStat: string;
  warnings: string[];
}

export interface MeetingRecord {
  id: string;
  date: string;
  title: string;
  relatedTodos: string[];
  body: string;
  filePath: string;
}

export interface AppConfig {
  repoRoot: string;
  meetingsDir: string;
  todosDir: string;
  notesDir: string;
  htmlArtifactsDir: string;
  rawQqDir: string;
  rawYuqueDir: string;
  localDir: string;
  dbPath: string;
  yuqueProfileDir: string;
  consolePort: number;
  snowlumaWsUrl: string;
  snowlumaHttpUrl: string;
  snowlumaToken: string;
  snowlumaWebuiUrl: string;
  qqTargetGroupName: string;
  qqTargetGroupId: string;
  qqSessionGapMinutes: number;
  yuqueNotesUrl: string;
  htmlArchiveAllowlist: string[];
  githubPagesHtmlBaseUrl: string;
  deepseekBaseUrl: string;
  deepseekApiKey: string;
  deepseekModel: string;
}

export interface GitStatusSummary {
  branch: string;
  ahead: number;
  behind: number;
  changedFiles: string[];
  clean: boolean;
}

export interface SystemHealthStatus {
  qqOnline: boolean;
  yuqueLoggedIn: boolean;
  deepseekConfigured: boolean;
  git: GitStatusSummary;
  warnings: string[];
}
