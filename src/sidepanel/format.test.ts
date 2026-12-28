import { describe, expect, it } from 'vitest';
import type { JobPhase, JobProgress } from '../shared/types';
import {
  formatBytes,
  formatDuration,
  formatEstimate,
  friendlyError,
  isIndeterminate,
  statusText,
  variantLabel,
} from './format';

const job = (phase: JobPhase, extra: Partial<JobProgress> = {}): JobProgress => ({
  jobId: 'j',
  detectionId: 'd',
  phase,
  ...extra,
});

describe('formatDuration', () => {
  it('handles unknown, rounding and hours', () => {
    expect(formatDuration(undefined)).toBe('');
    expect(formatDuration(0)).toBe('');
    expect(formatDuration(59.6)).toBe('1:00');
    expect(formatDuration(65)).toBe('1:05');
    expect(formatDuration(3600)).toBe('1:00:00');
    expect(formatDuration(7507)).toBe('2:05:07');
  });
});

describe('sizes', () => {
  it('switches to GB at 1000 MB', () => {
    expect(formatBytes(12_300_000)).toBe('12.3 MB');
    expect(formatBytes(340_000_000)).toBe('340 MB');
    expect(formatBytes(999_400_000)).toBe('999 MB');
    expect(formatBytes(999_700_000)).toBe('1.0 GB');
    expect(formatBytes(1_000_000_000)).toBe('1.0 GB');
    expect(formatBytes(2_200_000_000)).toBe('2.2 GB');
  });

  it('estimates from bitrate only when both numbers are known', () => {
    const v = { url: 'u', bandwidth: 8_000_000, height: 1080 };
    expect(formatEstimate({ durationSec: 340 }, v)).toBe('~340 MB');
    expect(formatEstimate({}, v)).toBe('');
    expect(formatEstimate({ durationSec: 340 }, { ...v, bandwidth: 0 })).toBe('');
    expect(variantLabel(v)).toBe('1080p');
  });
});

describe('statusText', () => {
  it('words every running phase', () => {
    expect(statusText(job('preparing'), 'master')).toBe('Starting…');
    expect(statusText(job('queued'), 'master')).toBe('Waiting for other downloads…');
    expect(statusText(job('manifest'), 'master')).toBe('Reading playlist…');
    expect(statusText(job('key'), 'master')).toBe('Fetching key…');
    expect(statusText(job('segments', { fetched: 12, total: 340, percent: 35 }), 'master', '1080p')).toBe(
      'Downloading 12/340 · 35% · 1080p',
    );
    expect(statusText(job('remux'), 'dash')).toBe('Converting to MP4…');
    expect(statusText(job('saving'), 'dash')).toBe('Saving…');
  });

  it('calls a direct file’s saving phase a download', () => {
    expect(statusText(job('saving', { percent: 35, received: 5 }), 'file')).toBe('Downloading · 35%');
    expect(statusText(job('saving'), 'file')).toBe('Downloading');
  });

  it('shows bytes, not percent, when a file’s size is unknown', () => {
    const p = job('saving', { percent: 0, received: 12_300_000 });
    expect(statusText(p, 'file')).toBe('Downloading 12.3 MB');
    expect(isIndeterminate(p, 'file')).toBe(true);
    expect(isIndeterminate(job('segments', { percent: 0 }), 'master')).toBe(false);
    expect(isIndeterminate(job('manifest'), 'master')).toBe(true);
  });
});

describe('friendlyError', () => {
  it('explains HTTP statuses, keeping the code', () => {
    expect(friendlyError('Error: HTTP 403')).toMatch(/refused.*HTTP 403.*Reload/);
    expect(friendlyError('Error: HTTP 401')).toMatch(/refused.*HTTP 401/);
    expect(friendlyError('Error: Failed after 5 attempts: Error: HTTP 404 for https://a/b.ts')).toMatch(
      /no longer.*HTTP 404/,
    );
    expect(friendlyError('Error: HTTP 410')).toMatch(/no longer/);
    expect(friendlyError('Error: HTTP 429')).toMatch(/Too many requests/);
    expect(friendlyError('Error: HTTP 503')).toMatch(/server had a problem.*503/);
  });

  it('recognises network failures', () => {
    expect(friendlyError('TypeError: Failed to fetch')).toMatch(/Network error/);
    expect(friendlyError('NetworkError when attempting to fetch')).toMatch(/Network error/);
  });

  it('passes other messages through', () => {
    const oom = 'The download stopped unexpectedly (possibly out of memory)';
    expect(friendlyError(oom)).toBe(oom);
    expect(friendlyError('Error: No segments found')).toBe('No segments found');
  });
});
