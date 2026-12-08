// packages/testing/src/client/__tests__/testEntity.privateFiles.test.ts

/**
 * @fileoverview testEntity uploads: a file field with `fieldSpecific.private` goes to the
 * adapter's private store and is written as `{ private: true, path }` (as the form does),
 * never to the public store; other file fields stay public. Security audit F4 2026-11-28.
 */

import { describe, it, expect, vi } from 'vitest';
import type { Mock } from 'vitest';

import { defineEntity } from '@donotdev/core';
import type { ICrudAdapter, IStorageAdapter } from '@donotdev/core';

import { testEntity } from '../testEntity';

const entity = defineEntity({
  name: 'Movement',
  collection: 'movements',
  fields: {
    note: { name: 'note', label: 'note', type: 'text', visibility: 'admin', validation: {} },
    proof: { name: 'proof', label: 'proof', type: 'document', visibility: 'admin', options: { fieldSpecific: { storagePath: 'stock', bucket: 'stock-proofs', private: true } } },
    manual: { name: 'manual', label: 'manual', type: 'document', visibility: 'guest', options: { fieldSpecific: { storagePath: 'docs' } } },
  },
});

function providers(options?: { deleteFails?: boolean; recordDeleteFails?: boolean }) {
  const add = vi.fn(async () => ({ id: 'm1' }));
  const crud = {
    add,
    get: vi.fn(async () => ({ id: 'm1' })),
    query: vi.fn(async () => ({ items: [{ id: 'm1' }], hasMore: false })),
    update: vi.fn(async () => undefined),
    delete: options?.recordDeleteFails
      ? vi.fn(async () => {
          throw new Error('record delete refused');
        })
      : vi.fn(async () => undefined),
  } as unknown as ICrudAdapter;
  const storage = {
    upload: vi.fn(async (_b: Blob, o?: { storagePath?: string; filename?: string }) => ({ url: `https://cdn/${o?.storagePath}/${o?.filename}`, path: `${o?.storagePath}/${o?.filename}` })),
    delete: vi.fn(async () => undefined),
    getUrl: vi.fn(async (p: string) => p),
    uploadPrivate: vi.fn(async (_b: Blob, o?: { storagePath?: string; filename?: string }) => ({ path: `${o?.storagePath}/${o?.filename}` })),
    deletePrivate: options?.deleteFails
      ? vi.fn(async () => {
          throw new Error('Object not found');
        })
      : vi.fn(async (_p: string, _o?: { signal?: AbortSignal; bucket?: string }) => undefined),
    getSignedUrl: vi.fn(async () => 'https://signed'),
  } satisfies IStorageAdapter;
  return { crud, storage, add };
}

const pathArg = (fn: Mock, call = 0) => String(fn.mock.calls[call]?.[0]);

describe('testEntity — private file fields', () => {
  it('uploads a private field to the private store and writes its path, no URL', async () => {
    const { crud, storage, add } = providers();

    await testEntity(entity, { providers: { crud, storage }, skip: ['get', 'list', 'listCard', 'update', 'delete'] });

    expect(storage.uploadPrivate).toHaveBeenCalledTimes(1);
    expect(storage.uploadPrivate.mock.calls[0]?.[1]).toMatchObject({ storagePath: 'stock', bucket: 'stock-proofs' });
    expect(storage.upload).toHaveBeenCalledTimes(1);
    expect(storage.upload.mock.calls[0]?.[1]?.storagePath).toBe('docs');

    const payload = (add.mock.calls[0] as unknown[] | undefined)?.[1] as Record<string, Record<string, unknown>>;
    expect(payload.proof).toMatchObject({ private: true, size: expect.any(Number) });
    expect(String(payload.proof?.path)).toMatch(/^stock\//);
    expect(payload.proof).not.toHaveProperty('url');
    expect(String(payload.manual?.url)).toMatch(/^https:\/\/cdn\/docs\//);
    // delete skipped: the record keeps its files
    expect(storage.delete).not.toHaveBeenCalled();
    expect(storage.deletePrivate).not.toHaveBeenCalled();
  });
});

describe('testEntity — cleanup deletes the uploaded files', () => {
  const skip = ['get', 'list', 'listCard', 'update'] as const;

  it('deletes each file from its store after the record', async () => {
    const { crud, storage } = providers();

    const result = await testEntity(entity, { providers: { crud, storage }, skip: [...skip] });

    expect(result.passed).toBe(true);
    expect(storage.deletePrivate).toHaveBeenCalledTimes(1);
    expect(pathArg(storage.deletePrivate)).toBe((await storage.uploadPrivate.mock.results[0]!.value).path);
    expect(storage.deletePrivate.mock.calls[0]?.[1]).toMatchObject({ bucket: 'stock-proofs' });
    expect(storage.delete).toHaveBeenCalledTimes(1);
    expect(pathArg(storage.delete)).toBe((await storage.upload.mock.results[0]!.value).path);
    expect(result.steps.filter((s) => s.step === 'delete-file')).toHaveLength(2);
    const order = result.steps.map((s) => s.step);
    expect(order.indexOf('delete')).toBeLessThan(order.indexOf('delete-file'));
  });

  it('a failed file delete fails the run (not swallowed)', async () => {
    const { crud, storage } = providers({ deleteFails: true });

    const result = await testEntity(entity, { providers: { crud, storage }, skip: [...skip] });

    expect(result.passed).toBe(false);
    const failed = result.steps.filter((s) => s.step === 'delete-file' && !s.passed);
    expect(failed).toHaveLength(1);
    expect(failed[0]?.error).toContain('Object not found');
    expect(storage.delete).toHaveBeenCalledTimes(1);
  });

  it('keeps the files when the record is kept (cleanup false) or its delete failed', async () => {
    const kept = providers();
    await testEntity(entity, { providers: kept, skip: [...skip], cleanup: false });
    expect(kept.storage.delete).not.toHaveBeenCalled();
    expect(kept.storage.deletePrivate).not.toHaveBeenCalled();

    const refused = providers({ recordDeleteFails: true });
    const result = await testEntity(entity, { providers: refused, skip: [...skip] });
    expect(result.passed).toBe(false);
    expect(refused.storage.delete).not.toHaveBeenCalled();
    expect(refused.storage.deletePrivate).not.toHaveBeenCalled();
  });
});
