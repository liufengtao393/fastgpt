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
    id: '20261215_0500_app_aux_outlinks',
    datasource: 'main',
    description:
      'Create app_records, app_log_keys, app_template_types, app_templates, app_template_tags, chat_input_guides, and outlinks tables (PR OB-5)',
    up: [
      `CREATE TABLE IF NOT EXISTS \`app_records\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`last_used_time\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_app_records_tmb_last\` (\`tmb_id\`, \`last_used_time\` DESC),
  UNIQUE KEY \`fg_app_records_tmb_app\` (\`tmb_id\`, \`app_id\`),
  KEY \`fg_app_records_team_app\` (\`team_id\`, \`app_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`app_log_keys\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`log_keys\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_app_log_keys_team_app\` (\`team_id\`, \`app_id\`),
  KEY \`fg_app_log_keys_app_id\` (\`app_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`app_template_types\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`type_id\` VARCHAR(128) NOT NULL,
  \`type_name\` VARCHAR(255) NOT NULL,
  \`type_order\` DOUBLE NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_app_tpl_types_type_id\` (\`type_id\`),
  KEY \`fg_app_tpl_types_order_id\` (\`type_order\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`app_templates\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`template_id\` VARCHAR(255) NOT NULL,
  \`name\` VARCHAR(512) NULL,
  \`intro\` TEXT NULL,
  \`avatar\` TEXT NULL,
  \`author\` VARCHAR(255) NULL,
  \`has_tags\` TINYINT(1) NOT NULL DEFAULT 0,
  \`type\` VARCHAR(64) NULL,
  \`is_active\` TINYINT(1) NULL,
  \`is_promoted\` TINYINT(1) NULL,
  \`promote_tags\` JSON NULL,
  \`hide_tags\` JSON NULL,
  \`recommend_text\` TEXT NULL,
  \`experience_url\` TEXT NULL,
  \`user_guide\` JSON NULL,
  \`is_quick_template\` TINYINT(1) NULL,
  \`sort_order\` DOUBLE NULL,
  \`workflow\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_app_tpl_template_id\` (\`template_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`app_template_tags\` (
  \`template_row_id\` VARCHAR(24) NOT NULL,
  \`tag_order\` INT NOT NULL,
  \`tag\` VARCHAR(255) NOT NULL,
  PRIMARY KEY (\`template_row_id\`, \`tag_order\`),
  KEY \`fg_app_tpl_tags_tag\` (\`tag\`, \`template_row_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`chat_input_guides\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`text\` MEDIUMTEXT NULL,
  \`text_sha256\` CHAR(64) GENERATED ALWAYS AS (COALESCE(SHA2(\`text\`, 256), RPAD('NULL', 64, '_'))) STORED NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_input_guide_app_text_sha\` (\`app_id\`, \`text_sha256\`),
  KEY \`fg_chat_input_guide_app_id\` (\`app_id\`, \`_id\` DESC)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`outlinks\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`share_id\` VARCHAR(128) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`type\` VARCHAR(64) NOT NULL,
  \`name\` VARCHAR(512) NULL,
  \`usage_points\` DOUBLE NULL,
  \`last_time\` DATETIME(3) NULL,
  \`show_running_status\` TINYINT(1) NULL,
  \`show_skill_references\` TINYINT(1) NULL,
  \`show_cite\` TINYINT(1) NULL,
  \`show_full_text\` TINYINT(1) NULL,
  \`can_download_source\` TINYINT(1) NULL,
  \`show_whole_response\` TINYINT(1) NULL,
  \`is_show_brand\` TINYINT(1) NULL,
  \`allow_anonymous\` TINYINT(1) NULL,
  \`limit_config\` JSON NULL,
  \`app\` JSON NULL,
  \`immediate_response\` TEXT NULL,
  \`default_response\` TEXT NULL,
  \`response_detail\` TINYINT(1) NULL,
  \`show_node_status\` TINYINT(1) NULL,
  \`show_raw_source\` TINYINT(1) NULL,
  \`wecom_bot_id\` VARCHAR(256) NULL,
  \`wechat_status\` VARCHAR(32) NULL,
  \`wechat_token\` VARCHAR(512) NULL,
  \`wechat_base_url\` VARCHAR(512) NULL,
  \`wechat_login_time\` VARCHAR(64) NULL,
  \`wechat_binding_id\` VARCHAR(128) NULL,
  \`wechat_qr_attempt_id\` VARCHAR(128) NULL,
  \`wechat_sync_buf\` TEXT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_outlinks_share_id\` (\`share_id\`),
  KEY \`fg_outlinks_team_tmb_app\` (\`team_id\`, \`tmb_id\`, \`app_id\`),
  KEY \`fg_outlinks_team_app_type\` (\`team_id\`, \`app_id\`, \`type\`),
  KEY \`fg_outlinks_app_type\` (\`app_id\`, \`type\`, \`_id\`),
  UNIQUE KEY \`fg_outlinks_wecom_bot_id\` (\`wecom_bot_id\`),
  KEY \`fg_outlinks_wechat_online\` (\`type\`, \`wechat_status\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
    ]
  }
];
