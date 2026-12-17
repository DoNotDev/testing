// packages/testing/src/client/testEntity.ts

/**
 * @fileoverview Full CRUD flow test for an entity: create → get → list → listCard → update → delete
 * @version 0.1.0
 * @since 0.1.0
 * @author AMBROISE PARK Consulting
 */

import {
  audienceVerdict,
  describeAudience,
  describeEntity,
  guestCaller,
  USER_ROLES,
  type Caller,
  type Entity,
  type EntityField,
} from '@donotdev/core';

import { createTestImageBlob, createTestFileBlob } from './testStorage';
import {
  generatePayload,
  getFileFields,
  isMultiFileField,
} from '../common/payloadGenerator';
import { reportEntity } from '../common/reporter';
import { sampleValue } from '../common/sampleValues';
import type {
  TestEntityOptions,
  TestEntityResult,
  TestStepResult,
  TestStep,
} from '../common/types';

// ============================================================================
// Step runner
// ============================================================================

async function runStep(
  step: TestStep,
  fn: () => Promise<unknown>
): Promise<TestStepResult> {
  const start = performance.now();
  try {
    const data = await fn();
    return {
      step,
      passed: true,
      duration: Math.round(performance.now() - start),
      data,
    };
  } catch (err) {
    return {
      step,
      passed: false,
      duration: Math.round(performance.now() - start),
      error: err instanceof Error ? err.message : String(err),
      errorDetail: err,
    };
  }
}

// ============================================================================
// File upload testing
// ============================================================================

/** A file uploaded by testEntity, deleted at cleanup from the store it went to */
interface UploadedTestFile {
  field: string;
  path: string;
  private: boolean;
  /** Bucket of the file (`fieldSpecific.bucket`), undefined for the adapter's default (public or private) */
  bucket?: string;
}

async function uploadTestFiles(
  fileFields: EntityField[],
  storage: NonNullable<TestEntityOptions['providers']['storage']>,
  storagePath?: string,
  signal?: AbortSignal
): Promise<{
  results: TestStepResult[];
  values: Record<string, unknown>;
  uploads: UploadedTestFile[];
}> {
  const results: TestStepResult[] = [];
  const values: Record<string, unknown> = {};
  const uploads: UploadedTestFile[] = [];

  for (const field of fileFields) {
    const isImage = ['image', 'images', 'avatar'].includes(field.type);
    const isMulti = isMultiFileField(field);
    const fieldSpecific = field.options?.fieldSpecific;
    const fieldStoragePath =
      (fieldSpecific &&
      'storagePath' in fieldSpecific &&
      typeof fieldSpecific.storagePath === 'string'
        ? fieldSpecific.storagePath
        : undefined) ?? storagePath;
    // File / document fields with fieldSpecific.private go to a private bucket
    // (stored value `{ private: true, path }`), as the form uploads them; images are public.
    const isPrivate =
      !isImage &&
      !!fieldSpecific &&
      'private' in fieldSpecific &&
      fieldSpecific.private === true;
    // Files go to the field's bucket (public or private), as the form uploads them
    const bucket =
      fieldSpecific &&
      'bucket' in fieldSpecific &&
      typeof fieldSpecific.bucket === 'string'
        ? fieldSpecific.bucket
        : undefined;

    const stepName: TestStep = isImage ? 'upload-image' : 'upload-file';

    const result = await runStep(stepName, async () => {
      const blob = isImage ? createTestImageBlob() : createTestFileBlob();
      const ext = isImage ? 'webp' : 'txt';
      const filename = `dndev_test_${field.name}_${Date.now()}.${ext}`;

      console.log(
        `  [${field.name}] uploading to ${isPrivate ? 'private ' : ''}${fieldStoragePath ?? '(root)'}/${filename}`
      );

      const uploadOptions = {
        storagePath: fieldStoragePath,
        filename,
        signal,
        onProgress: (pct: number) => {
          console.log(`  [${field.name}] progress: ${pct}%`);
        },
      };

      if (isPrivate) {
        const { path } = await storage.uploadPrivate(blob, { ...uploadOptions, bucket });
        uploads.push({ field: field.name, path, private: true, bucket });
        console.log(`  [${field.name}] uploaded (private): path=${path}`);
        const asset = {
          private: true,
          path,
          filename,
          size: blob.size,
          mimeType: blob.type,
        };
        values[field.name] = isMulti ? [asset] : asset;
        return { path };
      }

      const uploadResult = await storage.upload(blob, { ...uploadOptions, bucket });
      uploads.push({
        field: field.name,
        path: uploadResult.path,
        private: false,
        bucket,
      });

      console.log(
        `  [${field.name}] uploaded: url=${uploadResult.url}, path=${uploadResult.path}`
      );

      // Image fields expect Picture shape, file fields expect FileAsset shape
      if (isImage) {
        const picture = {
          fullUrl: uploadResult.url,
          thumbUrl: uploadResult.url,
        };
        values[field.name] = isMulti ? [picture] : picture;
      } else {
        const asset = {
          url: uploadResult.url,
          filename,
          size: blob.size,
          mimeType: blob.type,
        };
        values[field.name] = isMulti ? [asset] : asset;
      }

      return uploadResult;
    });

    results.push({ ...result, step: `${stepName}` as TestStep });

    // If upload failed, still add empty value to prevent create from failing on missing required field
    if (!result.passed) {
      values[field.name] = isMulti ? [] : null;
    }
  }

  return { results, values, uploads };
}

/**
 * The caller the update step writes as by default: the first rule of the entity's update
 * audience (its role, else a user; its tier when it names one), signed in. A server-only
 * audience (`[]`) has none: an admin, refused by the step.
 */
function updateCallerOf(entity: Entity): Caller {
  const rule = describeEntity(entity).access.audience.update[0];
  return {
    ...guestCaller(),
    uid: 'test-entity',
    role: rule ? (rule.role ?? USER_ROLES.USER) : USER_ROLES.ADMIN,
    ...(rule?.tier !== undefined && { tier: rule.tier }),
  };
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Run a full CRUD integration test on an entity.
 *
 * The update step writes as `options.caller` (default: the first caller the entity's
 * `access.update` audience names, e.g. a user for `'user'`, a pro-tier user for
 * `{ tier: 'pro' }`): it updates a text field that caller may edit, and fails when the
 * audience cannot admit the caller (owner and tenant rules: the server decides on the
 * stored row).
 *
 * @example
 * ```ts
 * import { testEntity } from '@donotdev/testing';
 * import { apartmentEntity } from '../../entities/apartment';
 *
 * const result = await testEntity(apartmentEntity, {
 *   providers: { crud, storage, callable },
 * });
 * ```
 */
export async function testEntity(
  entity: Entity,
  options: TestEntityOptions
): Promise<TestEntityResult> {
  const {
    providers,
    payload: overrides,
    cleanup = true,
    skip = [],
    storagePath,
    signal,
    caller = updateCallerOf(entity),
  } = options;
  const { crud } = providers;
  const collection = entity.collection;
  const totalStart = performance.now();
  const steps: TestStepResult[] = [];
  let createdId: string | undefined;

  // ── Step 0: Generate payload ──────────────────────────────────────────

  const genResult = await runStep('generate-payload', async () => {
    return generatePayload(entity, overrides);
  });
  steps.push(genResult);

  if (!genResult.passed) {
    return buildResult(
      entity,
      collection,
      steps,
      createdId,
      undefined,
      totalStart
    );
  }

  let payload = genResult.data as Record<string, unknown>;

  // ── Step 0b: Upload test files (if storage provided + entity has file fields) ──

  const fileFields = getFileFields(entity);
  let uploads: UploadedTestFile[] = [];
  if (fileFields.length > 0 && providers.storage) {
    const {
      results: uploadResults,
      values: fileValues,
      uploads: uploaded,
    } = await uploadTestFiles(fileFields, providers.storage, storagePath, signal);
    steps.push(...uploadResults);
    payload = { ...payload, ...fileValues };
    uploads = uploaded;
  } else if (fileFields.length > 0 && !providers.storage) {
    console.log(
      `  [warn] Entity has ${fileFields.length} file field(s) but no storage provider — skipping uploads`
    );
  }

  // ── Step 1: Create ────────────────────────────────────────────────────

  if (!skip.includes('create')) {
    const createResult = await runStep('create', async () => {
      console.log(
        `  [create] ${collection} — ${Object.keys(payload).length} fields`
      );
      const result = await crud.add(collection, payload);
      createdId = result.id;
      console.log(`  [create] id=${result.id}`);
      return result;
    });
    steps.push(createResult);

    if (!createResult.passed) {
      return buildResult(
        entity,
        collection,
        steps,
        createdId,
        payload,
        totalStart
      );
    }
  }

  // ── Step 2: Get ───────────────────────────────────────────────────────

  if (!skip.includes('get') && createdId) {
    const getResult = await runStep('get', async () => {
      const doc = await crud.get(collection, createdId!);
      if (!doc) throw new Error(`get returned null for id=${createdId}`);
      console.log(
        `  [get] found, keys: ${Object.keys(doc as object).join(', ')}`
      );
      return doc;
    });
    steps.push(getResult);
  }

  // ── Step 3: List (query) ──────────────────────────────────────────────

  if (!skip.includes('list')) {
    const listResult = await runStep('list', async () => {
      const result = await crud.query<{ id: string }>(collection, {
        limit: 5,
      });
      console.log(
        `  [list] items=${result.items.length}, hasMore=${result.hasMore}`
      );
      if (createdId) {
        const found = result.items.some((item) => item.id === createdId);
        if (!found) {
          console.log(
            `  [list] WARNING: created entity not found in list results`
          );
        }
      }
      return result;
    });
    steps.push(listResult);
  }

  // ── Step 4: ListCard (query with listCard schema type) ────────────────

  if (!skip.includes('listCard')) {
    const listCardResult = await runStep('listCard', async () => {
      const result = await crud.query(
        collection,
        { limit: 5 },
        undefined,
        'listCard'
      );
      console.log(
        `  [listCard] items=${result.items.length}, hasMore=${result.hasMore}`
      );
      return result;
    });
    steps.push(listCardResult);
  }

  // ── Step 5: Update ────────────────────────────────────────────────────

  if (!skip.includes('update') && createdId) {
    const updateResult = await runStep('update', async () => {
      const descriptor = describeEntity(entity);
      const { access } = descriptor;
      if (audienceVerdict(access.audience.update, caller, access) === 'no') {
        throw new Error(
          `role '${caller.role}' cannot update ${entity.name} (access.update: ${describeAudience(access.audience.update)})`
        );
      }
      // A text-kind field the user writes on edit (descriptor: write class
      // `user`, editable on edit for the caller), with a fresh sample
      const textEntry = Object.entries(entity.fields).find(([name]) => {
        const d = descriptor.fields[name];
        return (
          !!d &&
          name !== 'status' &&
          d.write === 'user' &&
          d.value.kind === 'text' &&
          d.editableFor(caller, 'edit')
        );
      });
      const updateData: Record<string, unknown> = {};
      if (textEntry) {
        const [name, field] = textEntry;
        updateData[name] = sampleValue(
          {
            entity: entity.name,
            name,
            label: field.label,
            value: descriptor.fields[name]!.value,
            validation: field.validation,
          },
          { index: 1, rand: () => 0.5 }
        );
      }

      if (Object.keys(updateData).length === 0) {
        console.log(
          `  [update] no text field editable by '${caller.role}', skipping update data`
        );
        return { skipped: true };
      }

      console.log(
        `  [update] ${createdId} — fields: ${Object.keys(updateData).join(', ')}`
      );
      await crud.update(collection, createdId!, updateData);
      return updateData;
    });
    steps.push(updateResult);
  }

  // ── Step 6: Delete ────────────────────────────────────────────────────

  let recordGone = !createdId;
  if (!skip.includes('delete') && createdId && cleanup) {
    const deleteResult = await runStep('delete', async () => {
      console.log(`  [delete] ${createdId}`);
      await crud.delete(collection, createdId!);
    });
    steps.push(deleteResult);
    recordGone = deleteResult.passed;
  }

  // ── Step 7: Delete the uploaded files ─────────────────────────────────
  // With their record (or when no record was created): public via delete, private via
  // deletePrivate. Each delete is a step: a failure fails the run. Kept when the record is
  // kept (skip 'delete', cleanup false) or its delete failed: the record still points at them.

  if (
    !skip.includes('delete') &&
    cleanup &&
    recordGone &&
    uploads.length > 0 &&
    providers.storage
  ) {
    const storage = providers.storage;
    for (const file of uploads) {
      const fileResult = await runStep('delete-file', async () => {
        console.log(
          `  [delete-file] ${file.field}: ${file.private ? 'private ' : ''}${file.path}`
        );
        if (file.private) await storage.deletePrivate(file.path, { signal, bucket: file.bucket });
        else await storage.delete(file.path, { signal, bucket: file.bucket });
        return file;
      });
      steps.push(fileResult);
    }
  }

  return buildResult(entity, collection, steps, createdId, payload, totalStart);
}

// ============================================================================
// Helpers
// ============================================================================

function buildResult(
  entity: Entity,
  collection: string,
  steps: TestStepResult[],
  createdId: string | undefined,
  payload: Record<string, unknown> | undefined,
  totalStart: number
): TestEntityResult {
  const result: TestEntityResult = {
    entity: entity.name,
    collection,
    passed: steps.every((s) => s.passed),
    steps,
    createdId,
    payload,
    duration: Math.round(performance.now() - totalStart),
  };

  reportEntity(result);
  return result;
}
