import type { Diagram } from '@/lib/domain/diagram';

export type Severity = 'critical' | 'high' | 'medium' | 'low';
export type Level = 'technical' | 'structural' | 'business' | 'future';

export interface SnapshotMeta {
    rows: Record<string, number>; // "schema.table" -> approximate rows
    fkRules: Record<string, string>; // relationship id -> raw definition
}
export interface Snapshot {
    id: string;
    at: string;
    fingerprint: string;
    diagram: Diagram;
    meta: SnapshotMeta;
}
export interface ChangeItem {
    kind:
        | 'table.added'
        | 'table.removed'
        | 'column.added'
        | 'column.removed'
        | 'column.changed'
        | 'index.added'
        | 'index.removed'
        | 'index.changed'
        | 'fk.added'
        | 'fk.removed'
        | 'check.added'
        | 'check.removed';
    table: string;
    name?: string;
    attribute?: string;
    before?: string;
    after?: string;
    text: string;
}
export interface Finding {
    id: string;
    source: 'rules' | 'reviewer';
    level: Level;
    severity: Severity;
    title: string;
    detail: string;
    table?: string;
    column?: string;
    consequence?: string;
    suggestion?: string;
    action?: 'undo' | 'redo' | 'improve' | 'accept';
    status: 'open' | 'sent' | 'dismissed' | 'resolved';
    note?: string;
}
export interface Report {
    feature: string;
    changeType: 'new_feature' | 'update' | 'fix' | 'refactor' | 'undo' | 'other';
    reason: string;
    module?: string;
    files?: string[];
    at: string;
}
export interface Review {
    verdict: 'approve' | 'approve_with_notes' | 'needs_changes' | 'undo';
    summary: string;
    reviewer: string;
    at: string;
}
export interface UndoPlan {
    sql: string[];
    dataLoss: string[];
}
export interface Change {
    id: string;
    seq: number;
    at: string;
    before: string;
    after: string;
    items: ChangeItem[];
    trigger: { source: 'hook' | 'watch' | 'agent' | 'ui'; command?: string; agent?: string };
    git: { branch?: string; commit?: string; files: string[] };
    report?: Report;
    review?: Review;
    findings: Finding[];
    undo: UndoPlan;
    asked: { report?: boolean; review?: boolean };
}
export interface Feedback {
    id: string;
    at: string;
    changeId: string;
    text: string;
    delivered: boolean;
    /** "audit-request" when the user asked for a reviewer audit from the panel. */
    kind?: string;
}
/** One problem in the existing database, found by the rules or the reviewer agent, with a safe way to fix it. */
export interface AuditFinding {
    id: string;
    /** Stable across runs for rule findings, so a dismissal sticks. */
    key: string;
    source: 'rules' | 'reviewer';
    severity: Severity;
    level: Level | 'normalization';
    title: string;
    detail: string;
    consequence?: string;
    suggestion?: string;
    /** Places it applies to, for people: table or table.column. */
    where: string[];
    /** Tables involved, for highlighting on the diagram. */
    tables: string[];
    /** Steps that fix it without breaking the running app. */
    path: string[];
    status: 'open' | 'sent' | 'dismissed' | 'resolved';
    note?: string;
}
export interface AuditState {
    rulesAt?: string;
    reviewerAt?: string;
    reviewerSummary?: string;
    /** A reviewer audit the user asked for: waiting for the agent, or handed to it. */
    request?: { at: string; status: 'waiting' | 'sent' };
    findings: AuditFinding[];
}
export interface ProjectContext {
    overview: string;
    stack?: string;
    modules?: { name: string; purpose: string; tables?: string[] }[];
    businessRules?: string[];
    conventions?: { tenantColumn?: string | null; moneyType?: string; notes?: string[] };
    updatedAt?: string;
}
/** Names of the variables that hold each part of the address. Names only: the values stay in the .env file. */
export interface EnvFields {
    engine: 'postgresql' | 'mysql' | 'sqlite';
    host?: string;
    port?: string;
    user?: string;
    password?: string;
    database: string;
}
export interface Connection {
    envFile?: string;
    /** A variable that holds the whole address. */
    envVar?: string;
    /** Separate variables for host, port, user, password and database. */
    fields?: EnvFields;
    allowRemote?: boolean;
}
export interface Config {
    name?: string;
    connection?: Connection;
    /** scope "risky" (default) runs the reviewer agent only on changes that need it (see needsReview); "all" on every change. */
    reviewer: { enabled: boolean; mode: 'advise' | 'gate'; scope?: 'risky' | 'all'; levels: Record<Level, boolean> };
    /** Ask before commands that destroy tables, columns or rows. */
    guard: boolean;
    pollSeconds: number;
    ignoreTables: string[];
}
