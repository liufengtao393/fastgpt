import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import appCreateHandler from '@/pages/api/core/app/create';
import appUpdateHandler from '@/pages/api/core/app/update';
import datasetCreateHandler from '@/pages/api/core/dataset/create';
import datasetUpdateHandler from '@/pages/api/core/dataset/update';
import { updateDatasetDataSystemIndexes } from '@/service/core/dataset/data/data';
import { createDatasetDataIndex } from '@/service/core/dataset/data/dataIndex';
import {
  cancelDocumentTrainingTask,
  retryDocumentTrainingWork
} from '@/service/core/dataset/training/documentActions';
import * as dalContainer from '@fastgpt/dal/db/container';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { closeDbRuntime, getConfiguredDbRuntime } from '@fastgpt/dal/db/runtime';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import { createOceanBaseTestHarness, type OceanBaseTestHarness } from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { EmbeddingModelDataSchema } from '@fastgpt/global/core/ai/model/schema';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import {
  TeamAppCreatePermissionVal,
  TeamDatasetCreatePermissionVal
} from '@fastgpt/global/support/permission/user/constant';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { getS3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import * as appAuth from '@fastgpt/service/support/permission/app/auth';
import * as vectorController from '@fastgpt/service/common/vectorDB/controller';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import * as inlineImageEntity from '@fastgpt/service/core/dataset/data/inlineImages/entity';
import * as collectionPermissionEnable from '@fastgpt/service/support/permission/collection/enable';
import { getFakeUsers } from '@test/datas/users';
import { countAppDocs, findAppById, insertAppDoc, updateOneAppDoc } from '@test/utils/appFixture';
import { findDatasetDataDocById, insertDatasetDataDocs } from '@test/utils/datasetDataFixture';
import { Call } from '@test/utils/request';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';

vi.mock('@fastgpt/service/common/string/tiktoken', () => ({
  countPromptTokens: vi.fn().mockResolvedValue(10)
}));

const s3TtlDdls = coreOceanBaseDdls.filter((ddl) => ddl.includes('s3_ttls'));
let sharedObHarness: OceanBaseTestHarness | undefined;
let sharedObUrl: string | undefined;

const restoreMongoRuntime = async () => {
  await closeDbRuntime();
  configureDalRuntime({ dialect: 'mongo' });
};

const withHybridOceanBaseMongoRuntime = async (fn: () => Promise<void>) => {
  await closeDbRuntime();
  try {
    if (sharedObUrl) {
      configureDalRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: sharedObUrl,
        requireLegacyMongo: true
      });
    } else {
      configureDalRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_hybrid_boundary',
        requireLegacyMongo: true,
        transactionRunner: async ({ execute }) => execute({ engine: 'oceanbase-hybrid' })
      });
    }
    await fn();
  } finally {
    await restoreMongoRuntime();
  }
};

describe('symmetric app/dataset/training S3-TTL transaction boundary', () => {
  beforeAll(async () => {
    const obUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim();
    if (!obUri) return;
    sharedObHarness = await createOceanBaseTestHarness({
      uri: obUri,
      tables: ['s3_ttls'],
      ddls: s3TtlDdls
    });
    const row = await sharedObHarness.db
      .selectNoFrom((eb) => eb.fn<string>('DATABASE', []).as('db'))
      .executeTakeFirstOrThrow();
    const parsedUrl = new URL(obUri);
    parsedUrl.pathname = `/${row.db}`;
    sharedObUrl = parsedUrl.toString();
    await restoreMongoRuntime();
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    if (getConfiguredDbRuntime()?.dialect !== 'mongo') {
      await restoreMongoRuntime();
    }
  });

  afterAll(async () => {
    await closeDbRuntime();
    await sharedObHarness?.close();
    sharedObHarness = undefined;
    sharedObUrl = undefined;
    configureDalRuntime({ dialect: 'mongo' });
  }, 60_000);

  it('dataset/create and dataset/update omit S3TtlRepoToken on non-S3 avatars and reject S3 avatar changes before callback in hybrid mode', async () => {
    const {
      members: [owner]
    } = await getFakeUsers(1);
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: owner.teamId,
      resourceId: null,
      tmbId: owner.tmbId,
      permission: TeamDatasetCreatePermissionVal
    });

    const origRunInTransaction = dalTransaction.runInTransaction;
    const txCalls: Array<{ repos: unknown[]; callbackRan: boolean }> = [];
    vi.spyOn(dalTransaction, 'runInTransaction').mockImplementation((fn, options) => {
      const entry = {
        repos: [...((options?.repos as unknown[]) ?? [])],
        callbackRan: false
      };
      txCalls.push(entry);
      return origRunInTransaction((tx) => {
        entry.callbackRan = true;
        return fn(tx);
      }, options);
    });

    const managedAvatarKey = `avatar/${owner.teamId}/ds-icon.png`;
    const managedAvatarUrl = `/api/system/img/${managedAvatarKey}`;

    let createdDatasetId = '';
    await withHybridOceanBaseMongoRuntime(async () => {
      const staticOk = await Call(datasetCreateHandler, {
        auth: owner,
        body: {
          name: 'static-dataset',
          type: DatasetTypeEnum.dataset,
          avatar: '/icon/logo.svg',
          intro: ''
        }
      });
      expect(staticOk.code).toBe(200);
      createdDatasetId = String(staticOk.data);
      expect(txCalls.at(-1)?.repos).not.toContain(S3TtlRepoToken);

      const failCallIndex = txCalls.length;
      const s3CreateFail = await Call(datasetCreateHandler, {
        auth: owner,
        body: {
          name: 's3-avatar-dataset',
          type: DatasetTypeEnum.dataset,
          avatar: managedAvatarUrl,
          intro: ''
        }
      });
      expect(s3CreateFail.code).toBe(500);
      const s3CreateTx = txCalls.slice(failCallIndex).find((c) => c.repos.includes(S3TtlRepoToken));
      expect(s3CreateTx).toBeDefined();
      expect(s3CreateTx!.callbackRan).toBe(false);
      expect(await injectRepo(DatasetRepoToken).count({ teamId: String(owner.teamId) })).toBe(1);

      const nameOnlyOk = await Call(datasetUpdateHandler, {
        auth: owner,
        body: { id: createdDatasetId, name: 'static-dataset-renamed' }
      });
      expect(nameOnlyOk.code).toBe(200);
      expect(txCalls.at(-1)?.repos).not.toContain(S3TtlRepoToken);

      const updateFailCallIndex = txCalls.length;
      const s3UpdateFail = await Call(datasetUpdateHandler, {
        auth: owner,
        body: { id: createdDatasetId, name: 'should-not-write', avatar: managedAvatarUrl }
      });
      expect(s3UpdateFail.code).toBe(500);
      const s3UpdateTx = txCalls
        .slice(updateFailCallIndex)
        .find((c) => c.repos.includes(S3TtlRepoToken));
      expect(s3UpdateTx).toBeDefined();
      expect(s3UpdateTx!.callbackRan).toBe(false);
      expect((await injectRepo(DatasetRepoToken).findById({ id: createdDatasetId }))?.name).toBe(
        'static-dataset-renamed'
      );
    });

    const baseAvatarSource = getS3AvatarSource();
    const avatarSourceMock = vi.mocked(getS3AvatarSource);
    const origAvatarSourceImpl = avatarSourceMock.getMockImplementation();
    const refreshAvatarSpy = vi
      .spyOn(baseAvatarSource, 'refreshAvatar')
      .mockResolvedValue(undefined);
    avatarSourceMock.mockImplementation(() => baseAvatarSource);
    try {
      const mongoUpdateOk = await Call(datasetUpdateHandler, {
        auth: owner,
        body: { id: createdDatasetId, avatar: managedAvatarUrl }
      });
      expect(mongoUpdateOk.code).toBe(200);
      expect((await injectRepo(DatasetRepoToken).findById({ id: createdDatasetId }))?.avatar).toBe(
        managedAvatarUrl
      );
      expect(refreshAvatarSpy).toHaveBeenCalledWith(
        managedAvatarUrl,
        '/icon/logo.svg',
        expect.anything()
      );
      refreshAvatarSpy.mockClear();

      await withHybridOceanBaseMongoRuntime(async () => {
        const sameAvatarCallIndex = txCalls.length;
        const sameAvatarOk = await Call(datasetUpdateHandler, {
          auth: owner,
          body: {
            id: createdDatasetId,
            name: 'managed-avatar-dataset-renamed',
            avatar: managedAvatarUrl
          }
        });
        expect(sameAvatarOk.code).toBe(200);
        const sameAvatarTxs = txCalls.slice(sameAvatarCallIndex);
        expect(sameAvatarTxs.length).toBeGreaterThanOrEqual(1);
        expect(sameAvatarTxs.every((c) => !c.repos.includes(S3TtlRepoToken))).toBe(true);
        expect(refreshAvatarSpy).not.toHaveBeenCalled();
        const persisted = await injectRepo(DatasetRepoToken).findById({ id: createdDatasetId });
        expect(persisted?.name).toBe('managed-avatar-dataset-renamed');
        expect(persisted?.avatar).toBe(managedAvatarUrl);
      });
    } finally {
      refreshAvatarSpy.mockRestore();
      if (origAvatarSourceImpl) {
        avatarSourceMock.mockImplementation(origAvatarSourceImpl);
      }
    }
  });

  it('app/create and app/update isolate static/cleared avatars from S3 avatar TTL transactions', async () => {
    const {
      members: [owner]
    } = await getFakeUsers(1);
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: owner.teamId,
      resourceId: null,
      tmbId: owner.tmbId,
      permission: TeamAppCreatePermissionVal
    });

    const origRunInTransaction = dalTransaction.runInTransaction;
    const txCalls: Array<{ repos: unknown[]; callbackRan: boolean }> = [];
    vi.spyOn(dalTransaction, 'runInTransaction').mockImplementation((fn, options) => {
      const entry = {
        repos: [...((options?.repos as unknown[]) ?? [])],
        callbackRan: false
      };
      txCalls.push(entry);
      return origRunInTransaction((tx) => {
        entry.callbackRan = true;
        return fn(tx);
      }, options);
    });

    const managedAvatarKey = `avatar/${owner.teamId}/app-icon.png`;
    const managedAvatarUrl = `/api/system/img/${managedAvatarKey}`;
    let createdAppId = '';

    await withHybridOceanBaseMongoRuntime(async () => {
      const staticOk = await Call(appCreateHandler, {
        auth: owner,
        body: {
          name: 'hybrid-static-app',
          type: AppTypeEnum.simple,
          avatar: '/icon/logo.svg',
          nodes: []
        }
      });
      expect(staticOk.code).toBe(200);
      createdAppId = String(staticOk.data);
      expect(txCalls.at(-1)?.repos).not.toContain(S3TtlRepoToken);

      const failCallIndex = txCalls.length;
      const s3CreateFail = await Call(appCreateHandler, {
        auth: owner,
        body: {
          name: 'hybrid-s3-app',
          type: AppTypeEnum.simple,
          avatar: managedAvatarUrl,
          nodes: []
        }
      });
      expect(s3CreateFail.code).toBe(500);
      const s3CreateTx = txCalls.slice(failCallIndex).find((c) => c.repos.includes(S3TtlRepoToken));
      expect(s3CreateTx).toBeDefined();
      expect(s3CreateTx!.callbackRan).toBe(false);
      expect(await countAppDocs({ name: 'hybrid-s3-app' })).toBe(0);

      const renameOk = await Call(appUpdateHandler, {
        auth: owner,
        query: { appId: createdAppId },
        body: { name: 'hybrid-static-app-renamed', avatar: '' }
      });
      expect(renameOk.code).toBe(200);
      expect(txCalls.at(-1)?.repos).not.toContain(S3TtlRepoToken);

      const updateFailCallIndex = txCalls.length;
      const s3UpdateFail = await Call(appUpdateHandler, {
        auth: owner,
        query: { appId: createdAppId },
        body: { name: 'should-not-write', avatar: managedAvatarUrl }
      });
      expect(s3UpdateFail.code).toBe(500);
      const s3UpdateTx = txCalls
        .slice(updateFailCallIndex)
        .find((c) => c.repos.includes(S3TtlRepoToken));
      expect(s3UpdateTx).toBeDefined();
      expect(s3UpdateTx!.callbackRan).toBe(false);
      expect((await findAppById(createdAppId))?.name).toBe('hybrid-static-app-renamed');
    });

    const baseAvatarSource = getS3AvatarSource();
    const avatarSourceMock = vi.mocked(getS3AvatarSource);
    const origAvatarSourceImpl = avatarSourceMock.getMockImplementation();
    const refreshAvatarSpy = vi
      .spyOn(baseAvatarSource, 'refreshAvatar')
      .mockResolvedValue(undefined);
    avatarSourceMock.mockImplementation(() => baseAvatarSource);
    try {
      const mongoOk = await Call(appUpdateHandler, {
        auth: owner,
        query: { appId: createdAppId },
        body: { avatar: managedAvatarUrl }
      });
      expect(mongoOk.code).toBe(200);
      expect((await findAppById(createdAppId))?.avatar).toBe(managedAvatarUrl);
      expect(refreshAvatarSpy).toHaveBeenCalledWith(
        managedAvatarUrl,
        '/icon/logo.svg',
        expect.anything()
      );
    } finally {
      refreshAvatarSpy.mockRestore();
      if (origAvatarSourceImpl) {
        avatarSourceMock.mockImplementation(origAvatarSourceImpl);
      }
    }
  });

  it('app/update allows renaming with the same managed avatar and fails closed on concurrent avatar drift in hybrid mode', async () => {
    const {
      members: [owner]
    } = await getFakeUsers(1);
    const avatarA = `/api/system/img/avatar/${owner.teamId}/same-a.png`;
    const avatarB = `/api/system/img/avatar/${owner.teamId}/drift-b.png`;
    const app = await insertAppDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      type: AppTypeEnum.simple,
      name: 'Managed Avatar App',
      avatar: avatarA
    });

    const origRunInTransaction = dalTransaction.runInTransaction;
    const txCalls: Array<{ repos: unknown[]; callbackRan: boolean }> = [];
    vi.spyOn(dalTransaction, 'runInTransaction').mockImplementation((fn, options) => {
      const entry = {
        repos: [...((options?.repos as unknown[]) ?? [])],
        callbackRan: false
      };
      txCalls.push(entry);
      return origRunInTransaction((tx) => {
        entry.callbackRan = true;
        return fn(tx);
      }, options);
    });

    const baseAvatarSource = getS3AvatarSource();
    const avatarSourceMock = vi.mocked(getS3AvatarSource);
    const origAvatarSourceImpl = avatarSourceMock.getMockImplementation();
    const refreshAvatarSpy = vi
      .spyOn(baseAvatarSource, 'refreshAvatar')
      .mockResolvedValue(undefined);
    avatarSourceMock.mockImplementation(() => baseAvatarSource);

    try {
      await withHybridOceanBaseMongoRuntime(async () => {
        // 1. 原样提交相同托管头像改名：不声明 S3TtlRepoToken、混合模式返回 200、不触发 S3 TTL。
        const sameAvatarOk = await Call(appUpdateHandler, {
          auth: owner,
          query: { appId: String(app._id) },
          body: { name: 'Managed Avatar Renamed', avatar: avatarA }
        });
        expect(sameAvatarOk.code).toBe(200);
        // app/update 之后会同步触发未 await 的 updateParentFoldersUpdateTime（同样仅声明 AppRepoToken）。
        const sameAvatarAppTxs = txCalls.filter((c) => c.repos.includes(AppRepoToken));
        expect(sameAvatarAppTxs.length).toBeGreaterThanOrEqual(1);
        expect(sameAvatarAppTxs[0]?.repos).toEqual([AppRepoToken]);
        expect(sameAvatarAppTxs.every((c) => !c.repos.includes(S3TtlRepoToken))).toBe(true);
        expect(txCalls.some((c) => c.repos.includes(S3TtlRepoToken))).toBe(false);
        expect(refreshAvatarSpy).not.toHaveBeenCalled();
        expect((await findAppById(app._id))?.name).toBe('Managed Avatar Renamed');
        expect((await findAppById(app._id))?.avatar).toBe(avatarA);

        // 2. 并发改头像：authApp 看到 avatarA，事务前 DB 变为 avatarB，提交 avatarA 触发回滚 + 补声明 fail-closed。
        txCalls.length = 0;
        const originalAuthApp = appAuth.authApp;
        const authSpy = vi.spyOn(appAuth, 'authApp').mockImplementationOnce(async (params) => {
          const authResult = await originalAuthApp(params);
          await updateOneAppDoc({
            filter: { _id: app._id },
            update: { $set: { avatar: avatarB } }
          });
          return authResult;
        });

        try {
          const driftFail = await Call(appUpdateHandler, {
            auth: owner,
            query: { appId: String(app._id) },
            body: { name: 'Should Rollback', avatar: avatarA }
          });
          expect(driftFail.code).toBe(500);
          expect(txCalls).toHaveLength(2);
          expect(txCalls[0]).toMatchObject({ repos: [AppRepoToken], callbackRan: true });
          expect(txCalls[1]).toMatchObject({
            repos: [AppRepoToken, S3TtlRepoToken],
            callbackRan: false
          });
          expect(refreshAvatarSpy).not.toHaveBeenCalled();
          const persisted = await findAppById(app._id);
          expect(persisted?.avatar).toBe(avatarB);
          expect(persisted?.name).toBe('Managed Avatar Renamed');
        } finally {
          authSpy.mockRestore();
        }
      });
    } finally {
      refreshAvatarSpy.mockRestore();
      if (origAvatarSourceImpl) {
        avatarSourceMock.mockImplementation(origAvatarSourceImpl);
      }
    }
  });

  it('retryDocumentTrainingWork and cancelDocumentTrainingTask declare S3TtlRepoToken only for S3 TTL branches', async () => {
    const {
      members: [owner]
    } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: { teamId, tmbId, name: 'doc-actions-boundary' }
    });
    const datasetId = String(dataset._id);
    const chunkImagePrefixId = createEntityId();
    const rawTextS3Key = `dataset/${datasetId}/parse-raw.txt`;
    const chunkImageKey = `dataset/${datasetId}/chunk-images/${chunkImagePrefixId}/file/${'b'.repeat(32)}.png`;

    const [collectionNoRaw, collectionWithRaw] = await injectRepo(
      DatasetCollectionRepoToken
    ).createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          name: 'retry-and-cancel-no-raw',
          nameSortKey: buildDatasetCollectionNameSortKey('retry-and-cancel-no-raw'),
          type: DatasetCollectionTypeEnum.file,
          chunkImagePrefixId,
          training: {
            status: 'active',
            usageId: createEntityId(),
            revision: 1,
            parse: { status: 'active' }
          }
        },
        {
          teamId,
          tmbId,
          datasetId,
          name: 'cancel-with-raw',
          nameSortKey: buildDatasetCollectionNameSortKey('cancel-with-raw'),
          type: DatasetCollectionTypeEnum.link,
          training: {
            status: 'active',
            usageId: createEntityId(),
            revision: 1,
            parse: { status: 'active', rawTextS3Key }
          }
        }
      ]
    });

    const colIdNoRaw = String(collectionNoRaw._id);
    const colIdWithRaw = String(collectionWithRaw._id);
    const [failedData] = await insertDatasetDataDocs([
      {
        teamId,
        tmbId,
        datasetId,
        collectionId: colIdNoRaw,
        q: 'failed text',
        chunkIndex: 0,
        indexes: [],
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'boom'
      }
    ]);
    const taskId = String(failedData._id);

    const origRunInTransaction = dalTransaction.runInTransaction;
    const txOptions: Array<Record<string, unknown>> = [];
    const callbackStarted = vi.fn();
    vi.spyOn(dalTransaction, 'runInTransaction').mockImplementation((fn, options) => {
      txOptions.push((options ?? {}) as Record<string, unknown>);
      return origRunInTransaction((tx) => {
        callbackStarted();
        return fn(tx);
      }, options);
    });

    await withHybridOceanBaseMongoRuntime(async () => {
      await retryDocumentTrainingWork({
        scope: { teamId, datasetId, collectionId: colIdNoRaw },
        taskId,
        edit: { q: 'updated plain text' }
      });
      expect(txOptions.at(-1)?.repos).not.toContain(S3TtlRepoToken);
      expect((await findDatasetDataDocById(taskId))?.q).toBe('updated plain text');

      const [failedImageData] = await insertDatasetDataDocs([
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: colIdNoRaw,
          q: 'needs image edit',
          chunkIndex: 1,
          indexes: [],
          indexStatus: DatasetDataIndexStageEnum.index,
          indexError: true,
          indexErrorMsg: 'boom'
        }
      ]);
      const failedImageTaskId = String(failedImageData._id);

      callbackStarted.mockClear();
      await expect(
        retryDocumentTrainingWork({
          scope: { teamId, datasetId, collectionId: colIdNoRaw },
          taskId: failedImageTaskId,
          edit: { q: `with image ![img](${chunkImageKey})` },
          imageUploadKeys: [chunkImageKey]
        })
      ).rejects.toThrow(DbConfigurationError);
      expect(callbackStarted).not.toHaveBeenCalled();
      expect(txOptions.at(-1)?.repos).toContain(S3TtlRepoToken);
      expect((await findDatasetDataDocById(failedImageTaskId))?.q).toBe('needs image edit');

      // 即使完整传入纯文本 { q, a }，只要既有 imageId 或 indexes 仍包含 chunk image，也必须声明 S3TtlRepoToken。
      const [existingImgIdData, existingIndexImgData, overwrittenImgData] =
        await insertDatasetDataDocs([
          {
            teamId,
            tmbId,
            datasetId,
            collectionId: colIdNoRaw,
            q: 'old q text',
            a: 'old a text',
            imageId: chunkImageKey,
            chunkIndex: 2,
            indexes: [],
            indexStatus: DatasetDataIndexStageEnum.index,
            indexError: true,
            indexErrorMsg: 'boom'
          },
          {
            teamId,
            tmbId,
            datasetId,
            collectionId: colIdNoRaw,
            q: 'old idx q',
            a: 'old idx a',
            chunkIndex: 3,
            indexes: [
              {
                type: DatasetDataIndexTypeEnum.custom,
                dataId: 'idx-with-chunk-img',
                text: `idx ![img](${chunkImageKey})`
              }
            ],
            indexStatus: DatasetDataIndexStageEnum.index,
            indexError: true,
            indexErrorMsg: 'boom'
          },
          {
            teamId,
            tmbId,
            datasetId,
            collectionId: colIdNoRaw,
            q: `old q ![img](${chunkImageKey})`,
            a: 'old a',
            chunkIndex: 4,
            indexes: [],
            indexStatus: DatasetDataIndexStageEnum.index,
            indexError: true,
            indexErrorMsg: 'boom'
          }
        ]);

      callbackStarted.mockClear();
      await expect(
        retryDocumentTrainingWork({
          scope: { teamId, datasetId, collectionId: colIdNoRaw },
          taskId: String(existingImgIdData._id),
          edit: { q: 'plain q', a: 'plain a' }
        })
      ).rejects.toThrow(DbConfigurationError);
      expect(callbackStarted).not.toHaveBeenCalled();
      expect(txOptions.at(-1)?.repos).toContain(S3TtlRepoToken);

      callbackStarted.mockClear();
      await expect(
        retryDocumentTrainingWork({
          scope: { teamId, datasetId, collectionId: colIdNoRaw },
          taskId: String(existingIndexImgData._id),
          edit: { q: 'plain q', a: 'plain a' }
        })
      ).rejects.toThrow(DbConfigurationError);
      expect(callbackStarted).not.toHaveBeenCalled();
      expect(txOptions.at(-1)?.repos).toContain(S3TtlRepoToken);

      // 纯文本完整覆盖旧 q/a 图片引用（且无其他 imageId/indexes 图片）时不触达 S3TtlRepoToken。
      await retryDocumentTrainingWork({
        scope: { teamId, datasetId, collectionId: colIdNoRaw },
        taskId: String(overwrittenImgData._id),
        edit: { q: 'replaced plain q', a: 'replaced plain a' }
      });
      expect(txOptions.at(-1)?.repos).not.toContain(S3TtlRepoToken);
      expect((await findDatasetDataDocById(String(overwrittenImgData._id)))?.q).toBe(
        'replaced plain q'
      );

      const noRawCancelled = await cancelDocumentTrainingTask({
        scope: { teamId, datasetId, collectionId: colIdNoRaw },
        taskId: colIdNoRaw
      });
      expect(noRawCancelled).toBe(true);
      expect(txOptions.at(-1)?.repos).not.toContain(S3TtlRepoToken);

      callbackStarted.mockClear();
      await expect(
        cancelDocumentTrainingTask({
          scope: { teamId, datasetId, collectionId: colIdWithRaw },
          taskId: colIdWithRaw
        })
      ).rejects.toThrow(DbConfigurationError);
      expect(callbackStarted).not.toHaveBeenCalled();
      expect(txOptions.at(-1)?.repos).toContain(S3TtlRepoToken);

      // 并发窗口下若 cancelParse 预读无 rawTextS3Key 但事务内出现可删除 key，应在 cancelTrainingTask 前以 409 中止。
      const origInjectRepo = dalContainer.injectRepo;
      const cancelTrainingTaskSpy = vi.fn();
      const injectColRepoSpy = vi.spyOn(dalContainer, 'injectRepo').mockImplementation(((
        token: typeof DatasetCollectionRepoToken
      ) => {
        const repo = origInjectRepo(token);
        if (token !== DatasetCollectionRepoToken) return repo;
        return new Proxy(repo, {
          get(target, prop, receiver) {
            if (prop === 'cancelTrainingTask') {
              return (...args: Parameters<typeof target.cancelTrainingTask>) => {
                cancelTrainingTaskSpy(...args);
                return target.cancelTrainingTask(...args);
              };
            }
            if (prop === 'findTrainingAdmissionById') {
              return async (args: Parameters<typeof target.findTrainingAdmissionById>[0]) => {
                if (!args.tx) {
                  return {
                    _id: colIdNoRaw,
                    name: 'retry-and-cancel-no-raw',
                    training: {
                      status: 'active' as const,
                      usageId: createEntityId(),
                      revision: 1,
                      parse: { status: 'active' as const }
                    }
                  };
                }
                const real = await target.findTrainingAdmissionById(args);
                return {
                  ...(real ?? {}),
                  _id: colIdNoRaw,
                  name: real?.name ?? 'retry-and-cancel-no-raw',
                  training: {
                    status: 'active' as const,
                    usageId: real?.training?.usageId ?? createEntityId(),
                    revision: real?.training?.revision ?? 1,
                    parse: { status: 'active' as const, rawTextS3Key }
                  }
                };
              };
            }
            return Reflect.get(target, prop, receiver);
          }
        });
      }) as typeof dalContainer.injectRepo);
      await expect(
        cancelDocumentTrainingTask({
          scope: { teamId, datasetId, collectionId: colIdNoRaw },
          taskId: colIdNoRaw
        })
      ).rejects.toBeInstanceOf(ApiHttpError);
      expect(cancelTrainingTaskSpy).not.toHaveBeenCalled();
      injectColRepoSpy.mockRestore();
    });

    const mongoCancelled = await cancelDocumentTrainingTask({
      scope: { teamId, datasetId, collectionId: colIdWithRaw },
      taskId: colIdWithRaw
    });
    expect(mongoCancelled).toBe(true);
    expect(
      await injectRepo(DatasetCollectionRepoToken).findTrainingAdmissionById({
        id: colIdWithRaw,
        teamId,
        datasetId
      })
    ).toBeTruthy();
  });

  it('writeDatasetDataIndex and updateDatasetDataSystemIndexes enforce conditional S3TtlRepoToken and concurrent image guard', async () => {
    const {
      members: [owner]
    } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: { teamId, tmbId, name: 'data-index-boundary' }
    });
    const datasetId = String(dataset._id);
    const chunkImagePrefixId = createEntityId();
    const chunkImageKey = `dataset/${datasetId}/chunk-images/${chunkImagePrefixId}/file/${'c'.repeat(32)}.png`;

    const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          name: 'data-index-collection',
          nameSortKey: buildDatasetCollectionNameSortKey('data-index-collection'),
          type: DatasetCollectionTypeEnum.virtual,
          chunkImagePrefixId
        }
      ]
    });
    const collectionId = String(collection._id);

    const [chunkDoc] = await insertDatasetDataDocs([
      {
        teamId,
        tmbId,
        datasetId,
        collectionId,
        q: 'plain initial q',
        a: '',
        chunkIndex: 0,
        indexes: [
          {
            type: DatasetDataIndexTypeEnum.default,
            dataId: 'sys-vec-1',
            text: 'plain initial q'
          }
        ],
        updateTime: new Date('2026-01-01T00:00:00.000Z')
      }
    ]);
    const dataId = String(chunkDoc._id);

    const embeddingModel = EmbeddingModelDataSchema.parse({
      modelId: '68ad85a7463006c963799a05',
      type: ModelTypeEnum.embedding,
      provider: 'openai',
      model: 'text-embedding-3-small',
      name: 'text-embedding-3-small',
      isActive: true,
      config: { defaultToken: 512, maxToken: 512, weight: 100 }
    });

    vi.spyOn(vectorController, 'insertDatasetDataVector').mockImplementation(
      async ({ beforeInsert, inputs }) => {
        await beforeInsert?.();
        return {
          tokens: 10,
          insertIds: inputs.map((_, i) => `mock-vec-${createEntityId()}-${i}`)
        };
      }
    );

    const origRunInTransaction = dalTransaction.runInTransaction;
    const txOptions: Array<Record<string, unknown>> = [];
    const callbackStarted = vi.fn();
    vi.spyOn(dalTransaction, 'runInTransaction').mockImplementation((fn, options) => {
      txOptions.push((options ?? {}) as Record<string, unknown>);
      return origRunInTransaction((tx) => {
        callbackStarted();
        return fn(tx);
      }, options);
    });

    const baseDataItem = {
      id: dataId,
      teamId,
      tmbId,
      datasetId,
      collectionId,
      sourceName: 'data-index-collection',
      isOwner: true,
      q: 'plain initial q',
      a: '',
      chunkIndex: 0,
      updateTime: chunkDoc.updateTime,
      indexes: [
        {
          type: DatasetDataIndexTypeEnum.default,
          dataId: 'sys-vec-1',
          text: 'plain initial q'
        }
      ],
      rebuilding: false
    };

    await withHybridOceanBaseMongoRuntime(async () => {
      // 1. 纯文本自定义索引必须省略 S3TtlRepoToken 并在混合模式下成功写入。
      const plainIndexRes = await createDatasetDataIndex({
        data: baseDataItem,
        type: DatasetDataIndexTypeEnum.custom,
        text: 'plain custom index',
        model: embeddingModel
      });
      expect(plainIndexRes.index.text).toBe('plain custom index');
      expect(txOptions.at(-1)?.repos).not.toContain(S3TtlRepoToken);
      const afterPlainDoc = await findDatasetDataDocById(dataId);
      expect(afterPlainDoc?.indexes.some((item) => item.text === 'plain custom index')).toBe(true);

      // 2. 含 chunk image 的自定义索引必须声明 S3TtlRepoToken 并在混合模式回调前 fail-closed 拒绝。
      callbackStarted.mockClear();
      await expect(
        createDatasetDataIndex({
          data: {
            ...baseDataItem,
            updateTime: afterPlainDoc?.updateTime ?? baseDataItem.updateTime,
            indexes: afterPlainDoc?.indexes ?? baseDataItem.indexes
          },
          type: DatasetDataIndexTypeEnum.custom,
          text: `custom img ![img](${chunkImageKey})`,
          model: embeddingModel
        })
      ).rejects.toThrow(DbConfigurationError);
      expect(callbackStarted).not.toHaveBeenCalled();
      expect(txOptions.at(-1)?.repos).toContain(S3TtlRepoToken);

      // 3. updateSystemIndexes 合并窗口内并发前插了含 chunk image 的自定义索引时，必须在落库前抛出可重试冲突而非回调内 S3Ttl 失配。
      const origInjectRepo = dalContainer.injectRepo;
      const persistSpy = vi.spyOn(inlineImageEntity, 'persistChunkImageReferences');
      const updateSysSpy = vi.fn();
      let injectedConcurrentAddition = false;
      const injectDataRepoSpy = vi.spyOn(dalContainer, 'injectRepo').mockImplementation(((
        token: typeof DatasetDataRepoToken
      ) => {
        const repo = origInjectRepo(token);
        if (token !== DatasetDataRepoToken) return repo;
        return new Proxy(repo, {
          get(target, prop, receiver) {
            if (prop === 'updateSystemIndexesAndContent') {
              return (...args: Parameters<typeof target.updateSystemIndexesAndContent>) => {
                updateSysSpy(...args);
                return target.updateSystemIndexesAndContent(...args);
              };
            }
            if (prop === 'findEditSnapshotById') {
              return async (args: Parameters<typeof target.findEditSnapshotById>[0]) => {
                const snapshot = await target.findEditSnapshotById(args);
                // 在事务外预读快照后、开启事务快照前并发前插自定义图片索引，命中事务内 canMerge 分支。
                if (!args.tx && !injectedConcurrentAddition) {
                  injectedConcurrentAddition = true;
                  await target.prependCustomIndex({
                    id: dataId,
                    newIndex: {
                      type: DatasetDataIndexTypeEnum.custom,
                      dataId: 'concurrent-chunk-img-vec',
                      text: `concurrent ![img](${chunkImageKey})`
                    },
                    expectedUpdateTime: snapshot?.updateTime ?? null,
                    updateTime: new Date('2026-01-01T00:01:00.000Z')
                  });
                }
                return snapshot;
              };
            }
            return Reflect.get(target, prop, receiver);
          }
        });
      }) as typeof dalContainer.injectRepo);

      await expect(
        updateDatasetDataSystemIndexes({
          dataId,
          q: 'updated plain q',
          a: '',
          model: embeddingModel
        })
      ).rejects.toThrow('数据已变化，请重试索引更新');
      expect(txOptions.at(-1)?.repos).not.toContain(S3TtlRepoToken);
      expect(updateSysSpy).not.toHaveBeenCalled();
      expect(persistSpy).not.toHaveBeenCalled();
      expect((await findDatasetDataDocById(dataId))?.q).toBe('plain initial q');

      persistSpy.mockRestore();
      injectDataRepoSpy.mockRestore();
    });

    // 4. 纯 Mongo 模式下，含 chunk image 的自定义索引可正常写入（ensure registerVectorWrite covered cleanly）。
    const latestDoc = await findDatasetDataDocById(dataId);
    const mongoIndexRes = await createDatasetDataIndex({
      data: {
        ...baseDataItem,
        updateTime: latestDoc?.updateTime ?? baseDataItem.updateTime,
        indexes: latestDoc?.indexes ?? baseDataItem.indexes
      },
      type: DatasetDataIndexTypeEnum.custom,
      text: `custom img ![img](${chunkImageKey})`,
      model: embeddingModel
    });
    expect(mongoIndexRes.index.text).toBe(`custom img ![img](${chunkImageKey})`);
    expect(
      (await findDatasetDataDocById(dataId))?.indexes.some((item) =>
        item.text.includes(chunkImageKey)
      )
    ).toBe(true);
  });

  it('retries retryDocumentTrainingWork and cancelDocumentTrainingTask with S3TtlRepoToken on concurrent image changes', async () => {
    const {
      members: [owner]
    } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: { teamId, tmbId, name: 'training-toctou-dataset' }
    });
    const datasetId = String(dataset._id);
    const chunkImagePrefixId = createEntityId();
    const chunkImageKey = `dataset/${datasetId}/chunk-images/${chunkImagePrefixId}/file/${'d'.repeat(32)}.png`;
    const datasetImageKey = `dataset/${datasetId}/cancel-concurrent-img.png`;

    const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          name: 'training-toctou-col',
          nameSortKey: buildDatasetCollectionNameSortKey('training-toctou-col'),
          type: DatasetCollectionTypeEnum.virtual,
          chunkImagePrefixId,
          training: {
            status: 'active',
            usageId: createEntityId(),
            revision: 1
          }
        }
      ]
    });
    const collectionId = String(collection._id);

    const [retryItem, cancelItem] = await insertDatasetDataDocs([
      {
        teamId,
        tmbId,
        datasetId,
        collectionId,
        q: 'plain before retry',
        a: '',
        chunkIndex: 0,
        indexes: [],
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'boom'
      },
      {
        teamId,
        tmbId,
        datasetId,
        collectionId,
        q: 'rebuild item without image',
        a: '',
        chunkIndex: 1,
        indexes: [],
        indexStatus: 'rebuildIndexFailed',
        indexError: true,
        indexErrorMsg: 'boom'
      }
    ]);

    const origRunInTransaction = dalTransaction.runInTransaction;
    const txCalls: Array<{ repos: unknown[]; callbackRan: boolean }> = [];
    vi.spyOn(dalTransaction, 'runInTransaction').mockImplementation((fn, options) => {
      const entry = {
        repos: [...((options?.repos as unknown[]) ?? [])],
        callbackRan: false
      };
      txCalls.push(entry);
      return origRunInTransaction((tx) => {
        entry.callbackRan = true;
        return fn(tx);
      }, options);
    });

    const origInjectRepo = dalContainer.injectRepo;
    const persistSpy = vi.spyOn(inlineImageEntity, 'persistChunkImageReferences');
    const cancelTrainingTaskSpy = vi.fn();
    let injectedRetryImage = false;
    let injectedCancelImage = false;

    const injectSpy = vi.spyOn(dalContainer, 'injectRepo').mockImplementation(((token: unknown) => {
      if (token === DatasetCollectionRepoToken) {
        const repo = origInjectRepo(DatasetCollectionRepoToken);
        return new Proxy(repo, {
          get(target, prop, receiver) {
            if (prop === 'cancelTrainingTask') {
              return (...args: Parameters<typeof target.cancelTrainingTask>) => {
                cancelTrainingTaskSpy(...args);
                return target.cancelTrainingTask(...args);
              };
            }
            return Reflect.get(target, prop, receiver);
          }
        });
      }
      if (token === DatasetDataRepoToken) {
        const repo = origInjectRepo(DatasetDataRepoToken);
        return new Proxy(repo, {
          get(target, prop, receiver) {
            if (prop === 'findEditableTrainingItem') {
              return async (args: Parameters<typeof target.findEditableTrainingItem>[0]) => {
                const item = await target.findEditableTrainingItem(args);
                if (item && args.tx && !injectedRetryImage) {
                  injectedRetryImage = true;
                  return { ...item, imageId: chunkImageKey };
                }
                return item;
              };
            }
            if (prop === 'findTrainingTaskById') {
              return async (args: Parameters<typeof target.findTrainingTaskById>[0]) => {
                const item = await target.findTrainingTaskById(args);
                if (item && args.tx && !injectedCancelImage) {
                  injectedCancelImage = true;
                  return { ...item, imageId: datasetImageKey };
                }
                return item;
              };
            }
            return Reflect.get(target, prop, receiver);
          }
        });
      }
      return origInjectRepo(token as typeof DatasetCollectionRepoToken);
    }) as typeof dalContainer.injectRepo);

    try {
      await withHybridOceanBaseMongoRuntime(async () => {
        // Site 2: retryDocumentTrainingWork 预读无图、事务内并发出现 chunk image -> 回滚并在第 2 次补声明 S3TtlRepoToken 后回调前拒绝。
        txCalls.length = 0;
        persistSpy.mockClear();
        await expect(
          retryDocumentTrainingWork({
            scope: { teamId, datasetId, collectionId },
            taskId: String(retryItem._id),
            edit: { q: 'still plain text' }
          })
        ).rejects.toThrow(DbConfigurationError);
        expect(txCalls).toHaveLength(2);
        expect(txCalls[0]?.repos).not.toContain(S3TtlRepoToken);
        expect(txCalls[0]?.callbackRan).toBe(true);
        expect(txCalls[1]?.repos).toContain(S3TtlRepoToken);
        expect(txCalls[1]?.callbackRan).toBe(false);
        expect(persistSpy).not.toHaveBeenCalled();

        // Site 3: cancelDocumentTrainingTask (非 cancelParse) 预读无图、事务内并发出现可删 dataset imageId -> cancelTrainingTask 前回滚并补声明重试。
        txCalls.length = 0;
        cancelTrainingTaskSpy.mockClear();
        await expect(
          cancelDocumentTrainingTask({
            scope: { teamId, datasetId, collectionId },
            taskId: String(cancelItem._id)
          })
        ).rejects.toThrow(DbConfigurationError);
        expect(txCalls).toHaveLength(2);
        expect(txCalls[0]?.repos).not.toContain(S3TtlRepoToken);
        expect(txCalls[0]?.callbackRan).toBe(true);
        expect(txCalls[1]?.repos).toContain(S3TtlRepoToken);
        expect(txCalls[1]?.callbackRan).toBe(false);
        expect(cancelTrainingTaskSpy).not.toHaveBeenCalled();
      });
    } finally {
      injectSpy.mockRestore();
      persistSpy.mockRestore();
    }
  });

  it('dataset/update rolls back and retries with collection/permission repos when permissionSync is enabled concurrently', async () => {
    const {
      members: [owner]
    } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId,
        tmbId,
        name: 'dataset-update-toctou',
        type: DatasetTypeEnum.apiDataset,
        collectionPermissionEnabled: false,
        apiDatasetServer: {
          apiServer: {
            baseUrl: 'https://api.example.com',
            authorization: 'Bearer token'
          },
          permissionSync: false
        }
      }
    });
    const datasetId = String(dataset._id);

    const origRunInTransaction = dalTransaction.runInTransaction;
    const txCalls: Array<{ repos: unknown[]; callbackRan: boolean }> = [];
    vi.spyOn(dalTransaction, 'runInTransaction').mockImplementation((fn, options) => {
      const entry = {
        repos: [...((options?.repos as unknown[]) ?? [])],
        callbackRan: false
      };
      txCalls.push(entry);
      return origRunInTransaction((tx) => {
        entry.callbackRan = true;
        return fn(tx);
      }, options);
    });

    const enableSpy = vi
      .spyOn(collectionPermissionEnable, 'enableDatasetCollectionPermissions')
      .mockResolvedValue({ collectionCount: 0 });
    const origInjectRepo = dalContainer.injectRepo;
    const injectSpy = vi.spyOn(dalContainer, 'injectRepo').mockImplementation(((
      token: typeof DatasetRepoToken
    ) => {
      const repo = origInjectRepo(token);
      if (token !== DatasetRepoToken) return repo;
      return new Proxy(repo, {
        get(target, prop, receiver) {
          if (prop === 'lockPermissionUpdateState') {
            return async (args: Parameters<typeof target.lockPermissionUpdateState>[0]) => {
              const locked = await target.lockPermissionUpdateState(args);
              if (!locked) return locked;
              return {
                ...locked,
                collectionPermissionEnabled: false,
                apiDatasetServer: {
                  apiServer: {
                    baseUrl: 'https://api.example.com',
                    authorization: 'Bearer token'
                  },
                  permissionSync: true
                }
              };
            };
          }
          return Reflect.get(target, prop, receiver);
        }
      });
    }) as typeof dalContainer.injectRepo);

    try {
      const res = await Call(datasetUpdateHandler, {
        auth: owner,
        body: { id: datasetId, name: 'dataset-update-toctou-renamed' }
      });
      expect(res.code).toBe(200);
      const updateTxCalls = txCalls.filter((call) => call.repos.includes(DatasetRepoToken));
      expect(updateTxCalls).toHaveLength(2);
      expect(updateTxCalls[0]?.repos).not.toContain(DatasetCollectionRepoToken);
      expect(updateTxCalls[0]?.repos).not.toContain(ResourcePermissionRepoToken);
      expect(updateTxCalls[1]?.repos).toContain(DatasetCollectionRepoToken);
      expect(updateTxCalls[1]?.repos).toContain(ResourcePermissionRepoToken);
      expect(enableSpy).toHaveBeenCalledTimes(1);
    } finally {
      injectSpy.mockRestore();
      enableSpy.mockRestore();
    }
  });
});
