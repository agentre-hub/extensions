// PostgreSQL 与 MySQL 执行器共用的查询参数与结果形状。

export interface Column {
  name: string;
  type: string;
}

/** 单元格已转成文本，null 表示 SQL 的 NULL。 */
export interface ResultSet {
  columns: Column[];
  rows: (string | null)[][];
  truncated: boolean;
}

export interface ExecuteOptions {
  values?: string[];
  maxRows: number;
  timeoutMs: number;
}
