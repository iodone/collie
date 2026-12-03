// M0 冻结的协议常量。语义真源是 docs/ARCHITECTURE.md。
export const MAX_HOPS = 8;
export const BUDGET_PER_HOUR = 100;
export const BUDGET_WINDOW_MINUTES = 60;
export const PRIORITY_MAX_CHANGES_PER_24H = 2;
export const PRIORITY_WINDOW_HOURS = 24;

export const ASK_FIRST = Object.freeze([
  "delete_data",
  "stop_service",
  "spend_money",
  "outbound_message",
  "product_direction",
  "rotate_secret",
  "change_permission",
]);

export const SNAPSHOT_BYTES_MAX = 4096;
export const RECENT_DECISIONS_MAX = 10;
