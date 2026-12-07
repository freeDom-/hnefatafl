import { describe, expect, it } from 'vitest';

import {
  nextReadinessVersion,
  readinessIsCurrent,
  readinessPublicationSuperseded,
} from './persistence';

const policy = { generation: 4, retired: false };
const record = { complete: true, storageGeneration: 4, version: 7 };

describe('versioned runtime readiness', () => {
  it('accepts only a current-generation, unpinned-record readiness', () => {
    expect(readinessIsCurrent(policy, record, null)).toBe(true);
    expect(readinessIsCurrent(policy, record, undefined)).toBe(true);
    expect(readinessIsCurrent(policy, record, { version: 7, storageGeneration: 4 })).toBe(false);
    expect(readinessIsCurrent(policy, record, { version: 6, storageGeneration: 4 })).toBe(true);
    // A marker from an older generation cannot invalidate a newer generation.
    expect(readinessIsCurrent(policy, record, { version: 99, storageGeneration: 3 })).toBe(true);
    expect(readinessIsCurrent(policy, { ...record, storageGeneration: 3 }, null)).toBe(false);
    expect(readinessIsCurrent({ generation: 4, retired: true }, record, null)).toBe(false);
    expect(readinessIsCurrent(policy, { ...record, complete: false }, null)).toBe(false);
    expect(readinessIsCurrent(policy, { ...record, version: 0 }, null)).toBe(false);
    expect(readinessIsCurrent(null, record, null)).toBe(false);
  });

  it('rejects a verification attempt that observed an older marker state', () => {
    expect(readinessPublicationSuperseded(undefined, { version: 9 })).toBe(false);
    expect(readinessPublicationSuperseded(-1, null)).toBe(false);
    expect(readinessPublicationSuperseded(-1, { version: 0 })).toBe(true);
    expect(readinessPublicationSuperseded(4, { version: 4 })).toBe(false);
    expect(readinessPublicationSuperseded(4, { version: 5 })).toBe(true);
    expect(readinessPublicationSuperseded(7, null)).toBe(false);
  });

  it('advances beyond both the previous record and any corruption marker', () => {
    expect(nextReadinessVersion(null, null)).toBe(1);
    expect(nextReadinessVersion({ version: 7 }, null)).toBe(8);
    expect(nextReadinessVersion({ version: 7 }, { version: 12 })).toBe(13);
    expect(nextReadinessVersion(null, { version: 3 })).toBe(4);
  });
});
