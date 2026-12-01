import { describe, expect, it, vi } from 'vitest';
import { createAgentRegistryVersionMonitor, projectAgentUpgradeVersion } from '../../server/agent-registry-version.js';

describe('Agent upgrade version from the Yeaft registry', () => {
  it.each([
    ['1.0.836', '1.0.836', null, true],
    ['1.0.836', '1.0.837', null, true],
    ['1.0.836', '1.0.99', '1.0.836', false],
    ['1.0.836', '1.0.836-rc.2', '1.0.836', false],
    ['1.0.836-rc.2', '1.0.836-rc.10', null, true],
    ['1.0.836', 'v1.0.836+test', null, true],
    ['1.0.836', 'unknown', null, false],
    [null, '1.0.836', null, false],
  ])('projects %s vs installed %s', (latest, installed, upgradeAvailable, upToDate) => {
    expect(projectAgentUpgradeVersion(latest, installed)).toEqual({ upgradeAvailable, upToDate });
  });

  it('uses pkg only and invalidates a previous version when the registry fails or returns invalid metadata', async () => {
    const fetchTags = vi.fn()
      .mockResolvedValueOnce(Response.json({ latest: '1.0.836' }))
      .mockResolvedValueOnce(Response.json({ latest: '1.0.836' }))
      .mockResolvedValueOnce(Response.json({ latest: 'not-a-version' }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json({ latest: '1.0.837' }));
    const logger = { warn: vi.fn(), info: vi.fn() };
    const monitor = createAgentRegistryVersionMonitor({ fetchTags, logger });
    expect(monitor.current()).toBeNull();
    await expect(monitor.refresh()).resolves.toBe(true);
    expect(monitor.current()).toBe('1.0.836');
    await expect(monitor.refresh()).resolves.toBe(false);
    await expect(monitor.refresh()).resolves.toBe(true);
    expect(monitor.current()).toBeNull();
    await expect(monitor.refresh()).resolves.toBe(false);
    await expect(monitor.refresh()).resolves.toBe(true);
    expect(monitor.current()).toBe('1.0.837');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledTimes(1);
    for (const [url, options] of fetchTags.mock.calls) {
      expect(url).toBe('https://pkg.yeaft.com/-/package/@yeaft%2fwebchat-agent/dist-tags');
      expect(options).toMatchObject({ signal: expect.any(AbortSignal), redirect: 'error' });
    }
  });
});
