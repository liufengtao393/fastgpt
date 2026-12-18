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
    id: '20261215_1800_agent_skills',
    datasource: 'main',
    description: 'Create agent_skills_versions, agent_skills and agent_skill_categories tables',
    up: [
      `CREATE TABLE IF NOT EXISTS \`agent_skills_versions\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`skill_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`version_name\` TEXT NULL,
  \`storage_key\` VARCHAR(1024) NOT NULL,
  \`runtime_skills_json\` JSON NULL,
  \`import_source_json\` JSON NULL,
  \`created_at\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_asv_skill_ctime_id\` (\`skill_id\`, \`created_at\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`agent_skills\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`parent_id\` VARCHAR(64) NULL,
  \`type\` VARCHAR(64) NULL,
  \`inherit_permission\` TINYINT(1) NULL DEFAULT 1,
  \`source\` VARCHAR(64) NULL,
  \`name\` TEXT NULL,
  \`description\` MEDIUMTEXT NULL,
  \`avatar\` TEXT NULL,
  \`team_id\` VARCHAR(24) NULL,
  \`tmb_id\` VARCHAR(64) NULL,
  \`create_time\` DATETIME(3) NULL,
  \`update_time\` DATETIME(3) NULL,
  \`delete_time\` DATETIME(3) NULL,
  \`current_version_id\` VARCHAR(24) NULL,
  \`current_runtime_skills_json\` JSON NULL,
  \`creation_status\` VARCHAR(64) NULL,
  \`creation_error\` MEDIUMTEXT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_as_team_parent_del\` (\`team_id\`, \`parent_id\`, \`delete_time\`, \`_id\`),
  KEY \`fg_as_src_team_ctime\` (\`source\`, \`team_id\`, \`create_time\`, \`_id\`),
  KEY \`fg_as_src_team_utime\` (\`source\`, \`team_id\`, \`update_time\`, \`_id\`),
  KEY \`fg_as_del_time\` (\`delete_time\`, \`_id\`),
  KEY \`fg_as_pending_create\` (\`creation_status\`, \`source\`, \`delete_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`agent_skill_categories\` (
  \`skill_id\` VARCHAR(24) NOT NULL,
  \`category\` VARCHAR(64) NOT NULL,
  \`position\` INT NOT NULL DEFAULT 0,
  PRIMARY KEY (\`skill_id\`, \`category\`),
  KEY \`fg_asc_cat_skill\` (\`category\`, \`skill_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
    ]
  }
];
