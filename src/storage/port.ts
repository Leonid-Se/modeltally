// Storage port for the sidecar database. The domain and core depend on
// this interface, never on a concrete SQLite driver; the adapter in
// adapters/sidecar implements it. Contracts for adapters:
// - `transaction` commits when the callback returns and rolls back
//   when it throws; nested transactions are not part of the contract.
// - SQL is built by the adapter repository; parameter values are
//   passed separately and bound by the driver, never interpolated.

export type SqlValue = string | number | bigint | null | Uint8Array;

export type SqlRow = Readonly<Record<string, SqlValue>>;

export interface SqlRunResult {
  readonly changes: number | bigint;
}

export interface StorageTransaction {
  execute(sql: string, params?: readonly SqlValue[]): SqlRunResult;
  query<Row>(sql: string, params: readonly SqlValue[], mapRow: (row: SqlRow) => Row): Row[];
  queryOne<Row>(
    sql: string,
    params: readonly SqlValue[],
    mapRow: (row: SqlRow) => Row,
  ): Row | undefined;
}

export interface SidecarDatabase {
  transaction<T>(work: (tx: StorageTransaction) => T): T;
  close(): void;
}

/** Owner-tunable payload retention; omitted values use the core defaults. */
export interface RetentionLimits {
  /** Maximum stored bytes for one payload blob. */
  readonly maxBlobBytes?: number;
  /** Lifetime of a stored payload blob. */
  readonly ttlMs?: number;
  /** Total byte budget for live payload blobs. */
  readonly budgetBytes?: number;
}

export interface SidecarStorageOptions {
  /** Create the database file and schema tables when missing. */
  readonly create: boolean;
  /** Open read-only where the sidecar is only being inspected. */
  readonly readOnly?: boolean;
  /** Payload retention limits for writes through this handle. */
  readonly retention?: RetentionLimits;
}

export interface SidecarStoragePort {
  open(path: string, options: SidecarStorageOptions): SidecarDatabase;
}
