import { ConsistentHashRing } from '../src/storage/ConsistentHashRing';

describe('ConsistentHashRing', () => {
  test('distributes keys across virtual nodes without hot-spotting', () => {
    const ring = new ConsistentHashRing([
      { id: 'node-alpha', virtualNodes: 150, healthy: true },
      { id: 'node-beta', virtualNodes: 150, healthy: true },
      { id: 'node-gamma', virtualNodes: 150, healthy: true },
    ]);

    const stats = ring.getDistributionStats(3000);
    expect(stats).toHaveLength(3);
    for (const s of stats) {
      // Each of 3 nodes with 150 vnodes should hold roughly 22% - 45% of the ring
      expect(s.ringOwnershipPercent).toBeGreaterThan(20);
      expect(s.ringOwnershipPercent).toBeLessThan(48);
      expect(s.sampleKeyPercent).toBeGreaterThan(20);
      expect(s.sampleKeyPercent).toBeLessThan(48);
    }
  });

  test('returns distinct physical nodes in preference list and skips offline nodes', () => {
    const ring = new ConsistentHashRing([
      { id: 'node-alpha', virtualNodes: 150, healthy: true },
      { id: 'node-beta', virtualNodes: 150, healthy: false },
      { id: 'node-gamma', virtualNodes: 150, healthy: true },
      { id: 'node-delta', virtualNodes: 150, healthy: true },
    ]);

    const pref = ring.getPreferenceList('chunk-abc-123', 3, { healthyOnly: true });
    expect(pref).toHaveLength(3);
    expect(new Set(pref).size).toBe(3);
    expect(pref).not.toContain('node-beta');
  });

  test('minimizes key movement when adding a 4th node (~1/4 keys move)', () => {
    const before = [
      { id: 'node-alpha', virtualNodes: 150 },
      { id: 'node-beta', virtualNodes: 150 },
      { id: 'node-gamma', virtualNodes: 150 },
    ];
    const after = [...before, { id: 'node-delta', virtualNodes: 150 }];

    const movement = ConsistentHashRing.measureRebalanceMovement(before, after, 3000);
    // Theoretical movement is 25% (1/4); verify it stays well below 40%
    expect(movement.movedPercent).toBeGreaterThan(10);
    expect(movement.movedPercent).toBeLessThan(40);
  });
});
