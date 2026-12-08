// packages/testing/src/client/testStorage.ts

/**
 * @fileoverview Standalone storage adapter test — upload, getUrl, delete
 * @version 0.1.0
 * @since 0.1.0
 * @author AMBROISE PARK Consulting
 */

import { reportStorage } from '../common/reporter';
import type {
  TestStorageOptions,
  TestStorageResult,
  TestStepResult,
} from '../common/types';

// ============================================================================
// Test blob generation
// ============================================================================

/**
 * Generate a minimal valid WebP blob (1x1, lossless) for testing image uploads: image
 * fields store WebP only, and the generated storage rules of their bucket allow
 * `image/webp` only.
 */
export function createTestImageBlob(): Blob {
  const webp = Uint8Array.from(
    atob('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=='),
    (char) => char.charCodeAt(0)
  );
  return new Blob([webp], { type: 'image/webp' });
}

/**
 * Generate a minimal test file blob
 */
export function createTestFileBlob(): Blob {
  return new Blob(['test file content from @donotdev/testing'], {
    type: 'text/plain',
  });
}

// ============================================================================
// Step runner
// ============================================================================

async function runStep(
  step: TestStepResult['step'],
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
// Public API
// ============================================================================

/**
 * Test a storage adapter: upload → getUrl → delete
 *
 * @example
 * ```ts
 * import { testStorage } from '@donotdev/testing';
 * import { SupabaseStorageAdapter } from '@donotdev/supabase';
 *
 * const result = await testStorage({
 *   storage: new SupabaseStorageAdapter(supabase),
 *   storagePath: 'test',
 * });
 * ```
 */
export async function testStorage(
  options: TestStorageOptions
): Promise<TestStorageResult> {
  const { storage, storagePath, bucket, signal } = options;
  const totalStart = performance.now();
  const steps: TestStepResult[] = [];
  let uploadedPath: string | undefined;

  // Step 1: Upload
  const uploadResult = await runStep('storage-upload', async () => {
    const blob = createTestImageBlob();
    const result = await storage.upload(blob, {
      storagePath,
      bucket,
      filename: `dndev_test_${Date.now()}.webp`,
      signal,
    });
    uploadedPath = result.path;
    return result;
  });
  steps.push(uploadResult);

  // Step 2: Get URL (only if upload succeeded)
  if (uploadResult.passed && uploadedPath) {
    const getUrlResult = await runStep('storage-get-url', async () => {
      return storage.getUrl(uploadedPath!, { bucket });
    });
    steps.push(getUrlResult);
  }

  // Step 3: Delete (cleanup, only if upload succeeded)
  if (uploadResult.passed && uploadedPath) {
    const deleteResult = await runStep('storage-delete', async () => {
      await storage.delete(uploadedPath!, { bucket });
    });
    steps.push(deleteResult);
  }

  const result: TestStorageResult = {
    passed: steps.every((s) => s.passed),
    steps,
    duration: Math.round(performance.now() - totalStart),
  };

  reportStorage(result);
  return result;
}
