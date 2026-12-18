import { sql, type Kysely } from 'kysely';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { PersistedDateSchema } from '../parse';

/**
 * 解析 OceanBase TEXT/JSON 列返回值：
 * - mysql2 对 `JSON` 列默认已解析为 JS 对象，而 `TEXT` 降级列或兼容驱动可能返回 JSON 字符串；
 * - 解析失败时回退原值交由调用方或下游 Zod 归一化拦截，不在底层静默吞丢类型异常。
 */
export const parseOceanBaseJsonColumn = (value: unknown): unknown => {
  if (typeof value !== 'string') {
    return value;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
};

/** 从当前 OceanBase 执行器（直连或事务连接）读取服务端 `UTC_TIMESTAMP(3)` 权威时间。 */
export const readOceanBaseUtcServerTime = async <TDatabase>(
  executor: Kysely<TDatabase>
): Promise<Date> => {
  const row = await executor
    .selectNoFrom(() => sql<Date>`UTC_TIMESTAMP(3)`.as('db_now'))
    .executeTakeFirstOrThrow();
  return PersistedDateSchema.parse(isPlainRecord(row) ? row.db_now : row);
};
