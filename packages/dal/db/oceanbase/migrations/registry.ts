import type { OceanBaseDdlMigration } from './types';

/**
 * 开源主仓 OceanBase（4.3+ / SeekDB MySQL 兼容模式）版本化 DDL 迁移注册表。
 *
 * 不可变与兼容性红线：
 * - 已发布的迁移严禁原地修改 `up` 语句，也不得直接导入可变的 `oceanbase/table.ts` DDL 常量
 *   （必须冻结对应版本的 SQL 快照；否则后续扩列修改 `table.ts` 会立即触发已部署环境 SHA-256 `checksum_mismatch`）；
 * - Phase 1B 迁移必须严格按 `PHASE1B_OCEANBASE_MIGRATION_SLOTS` 预分配的 `id` 与 `datasource` 升序插入
 *   （`OB-1`: `20261215_0100_infra_locks` .. `OB-20`: `20261215_2000_dataset_datas_qa`），
 *   并在 `up` 中冻结与该版本 `oceanbase/table.ts` 一致的建表 SQL；
 * - 后续增量表结构变更按 `YYYYMMDD_NNNN_<slug>` 严格递增追加新版本 `ALTER` 迁移（Expand-Contract），
 *   避免破坏性删列/删表阻断旧版本二进制回滚。
 */
export const coreOceanBaseDdlMigrations: readonly OceanBaseDdlMigration[] = [
  {
    id: '20261208_0001_app_registrations',
    datasource: 'main',
    description: 'Create app_registrations table (Pilot 0)',
    up: [
      `CREATE TABLE IF NOT EXISTS \`app_registrations\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NULL,
  \`created_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_app_reg_team\` (\`team_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
    ]
  },
  {
    id: '20261215_1100_eval_sandbox',
    datasource: 'main',
    description: 'Create eval_items, evals, and agent_sandbox_instances_v3 tables (OB-11)',
    up: [
      `CREATE TABLE IF NOT EXISTS \`eval_items\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`eval_id\` VARCHAR(24) NOT NULL,
  \`question\` MEDIUMTEXT NOT NULL,
  \`expected_response\` MEDIUMTEXT NOT NULL,
  \`history\` MEDIUMTEXT NULL,
  \`global_variables\` JSON NULL,
  \`response\` MEDIUMTEXT NULL,
  \`response_time\` DATETIME(3) NULL,
  \`status\` INT NULL DEFAULT 0,
  \`retry\` INT NULL DEFAULT 3,
  \`finish_time\` DATETIME(3) NULL,
  \`accuracy\` DOUBLE NULL,
  \`relevance\` DOUBLE NULL,
  \`semantic_accuracy\` DOUBLE NULL,
  \`score\` DOUBLE NULL,
  \`error_message\` MEDIUMTEXT NULL,
  \`claim_expired_at\` DATETIME(3) NULL,
  \`claim_token\` VARCHAR(128) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_eval_items_eval_status_id\` (\`eval_id\`, \`status\`, \`_id\`),
  KEY \`fg_eval_items_eval_id\` (\`eval_id\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`evals\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`usage_id\` VARCHAR(24) NOT NULL,
  \`eval_model_id\` VARCHAR(255) NULL,
  \`eval_model\` VARCHAR(255) NULL,
  \`name\` TEXT NOT NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`finish_time\` DATETIME(3) NULL,
  \`score\` DOUBLE NULL,
  \`error_message\` MEDIUMTEXT NULL,
  \`dispatch_pending\` TINYINT(1) NULL,
  \`dispatch_digest\` VARCHAR(255) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_evals_team_create_id\` (\`team_id\`, \`create_time\`, \`_id\`),
  KEY \`fg_evals_team_tmb_create_id\` (\`team_id\`, \`tmb_id\`, \`create_time\`, \`_id\`),
  KEY \`fg_evals_team_id\` (\`team_id\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`agent_sandbox_instances_v3\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`provider\` VARCHAR(64) NOT NULL DEFAULT 'opensandbox',
  \`instance_id\` VARCHAR(255) NULL,
  \`sandbox_id\` VARCHAR(191) NOT NULL,
  \`source_type\` VARCHAR(64) NOT NULL,
  \`source_id\` VARCHAR(191) NOT NULL,
  \`user_id\` VARCHAR(191) NOT NULL,
  \`status\` VARCHAR(64) NOT NULL,
  \`last_active_at\` DATETIME(3) NOT NULL,
  \`created_at\` DATETIME(3) NULL,
  \`limit_json\` JSON NULL,
  \`storage_json\` JSON NULL,
  \`workspace_claim_name\` VARCHAR(255) NULL,
  \`team_id\` VARCHAR(128) NULL,
  \`image\` JSON NULL,
  \`version_id\` VARCHAR(128) NULL,
  \`operation_id\` VARCHAR(128) NULL,
  \`operation_type\` VARCHAR(64) NULL,
  \`operation_phase\` VARCHAR(128) NULL,
  \`operation_previous_status\` VARCHAR(64) NULL,
  \`operation_started_at\` DATETIME(3) NULL,
  \`operation_heartbeat_at\` DATETIME(3) NULL,
  \`operation_failed_at\` DATETIME(3) NULL,
  \`operation_retry_after\` DATETIME(3) NULL,
  \`operation_error\` TEXT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_sb_v3_provider_sandbox\` (\`provider\`, \`sandbox_id\`),
  UNIQUE KEY \`fg_sb_v3_source_unique\` (\`source_type\`, \`source_id\`, \`user_id\`),
  KEY \`fg_sb_v3_team_status\` (\`team_id\`, \`status\`),
  KEY \`fg_sb_v3_status_active\` (\`status\`, \`last_active_at\`),
  KEY \`fg_sb_v3_status_op_hb\` (\`status\`, \`operation_heartbeat_at\`),
  KEY \`fg_sb_v3_ws_claim\` (\`workspace_claim_name\`),
  KEY \`fg_sb_v3_last_active\` (\`last_active_at\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
    ]
  }
];
