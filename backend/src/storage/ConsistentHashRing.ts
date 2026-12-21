import crypto from 'crypto';

export interface RingNodeConfig {
  id: string;
  virtualNodes: number;
  healthy?: boolean;
}

export interface RingPoint {
  position: number; // uint32 [0, 2^32 - 1]
  nodeId: string;
  vnodeIndex: number;
}

export interface RingDistributionStat {
  nodeId: string;
  vnodes: number;
  ringOwnershipPercent: number;
  sampleKeyPercent: number;
}

/**
 * Deterministic Consistent Hash Ring using SHA-256 truncated to uint32
 * with configurable virtual nodes per physical storage node.
 *
 * Key placement walks clockwise from hash(key) and selects up to
 * `replicationFactor` distinct physical nodes, skipping unhealthy nodes
 * when a healthy node set is provided.
 */
export class ConsistentHashRing {
  private ring: RingPoint[] = [];
  private nodes: Map<string, RingNodeConfig> = new Map();

  constructor(initialNodes: RingNodeConfig[] = []) {
    for (const node of initialNodes) {
      this.nodes.set(node.id, { ...node });
    }
    this.rebuild();
  }

  /** Hash any string into an unsigned 32-bit integer on [0, 2^32 - 1]. */
  public static hashPosition(input: string): number {
    const digest = crypto.createHash('sha256').update(input).digest();
    return digest.readUInt32BE(0);
  }

  public addNode(node: RingNodeConfig): void {
    this.nodes.set(node.id, { ...node });
    this.rebuild();
  }

  public removeNode(nodeId: string): void {
    this.nodes.delete(nodeId);
    this.rebuild();
  }

  public setNodeHealth(nodeId: string, healthy: boolean): void {
    const existing = this.nodes.get(nodeId);
    if (existing) {
      existing.healthy = healthy;
    }
  }

  public getNodes(): RingNodeConfig[] {
    return Array.from(this.nodes.values());
  }

  public getRingPoints(): RingPoint[] {
    return this.ring;
  }

  private rebuild(): void {
    const points: RingPoint[] = [];
    for (const node of this.nodes.values()) {
      const vnodes = Math.max(1, node.virtualNodes);
      for (let i = 0; i < vnodes; i++) {
        const position = ConsistentHashRing.hashPosition(`${node.id}#vnode-${i}`);
        points.push({ position, nodeId: node.id, vnodeIndex: i });
      }
    }
    points.sort((a, b) => a.position - b.position);
    this.ring = points;
  }

  /** Binary search for first ring point with position >= target, wrapping to 0. */
  private findStartIndex(targetPos: number): number {
    if (this.ring.length === 0) return -1;
    let low = 0;
    let high = this.ring.length - 1;
    let ans = 0;

    while (low <= high) {
      const mid = (low + high) >>> 1;
      if (this.ring[mid].position >= targetPos) {
        ans = mid;
        high = mid - 1;
      } else {
        low = mid + 1;
      }
    }
    return ans;
  }

  /**
   * Returns up to `count` distinct physical node IDs in clockwise preference order.
   * When `healthyOnly` is true, skips nodes marked healthy === false.
   */
  public getPreferenceList(
    key: string,
    count: number,
    options: { healthyOnly?: boolean; excludeNodeIds?: Set<string> } = {}
  ): string[] {
    if (this.ring.length === 0 || count <= 0) return [];

    const healthyOnly = options.healthyOnly ?? true;
    const exclude = options.excludeNodeIds;
    const targetPos = ConsistentHashRing.hashPosition(key);
    const startIdx = this.findStartIndex(targetPos);

    const selected: string[] = [];
    const seen = new Set<string>();

    for (let offset = 0; offset < this.ring.length && selected.length < count; offset++) {
      const idx = (startIdx + offset) % this.ring.length;
      const point = this.ring[idx];
      if (seen.has(point.nodeId)) continue;
      seen.add(point.nodeId);

      if (exclude && exclude.has(point.nodeId)) continue;
      const nodeCfg = this.nodes.get(point.nodeId);
      if (healthyOnly && nodeCfg && nodeCfg.healthy === false) continue;

      selected.push(point.nodeId);
    }

    return selected;
  }

  public getPrimaryNode(key: string, healthyOnly = true): string | null {
    const list = this.getPreferenceList(key, 1, { healthyOnly });
    return list[0] ?? null;
  }

  /** Compute arc-length ownership and sample key distribution across nodes. */
  public getDistributionStats(sampleCount = 2000): RingDistributionStat[] {
    const nodeArc = new Map<string, number>();
    const sampleHits = new Map<string, number>();
    for (const nodeId of this.nodes.keys()) {
      nodeArc.set(nodeId, 0);
      sampleHits.set(nodeId, 0);
    }

    const RING_SIZE = 2 ** 32;
    if (this.ring.length > 0) {
      for (let i = 0; i < this.ring.length; i++) {
        const curr = this.ring[i];
        const prev = this.ring[(i - 1 + this.ring.length) % this.ring.length];
        const arc =
          i === 0
            ? curr.position + (RING_SIZE - prev.position)
            : curr.position - prev.position;
        nodeArc.set(curr.nodeId, (nodeArc.get(curr.nodeId) || 0) + arc);
      }

      for (let k = 0; k < sampleCount; k++) {
        const primary = this.getPrimaryNode(`sample-chunk-key-${k}`, false);
        if (primary) {
          sampleHits.set(primary, (sampleHits.get(primary) || 0) + 1);
        }
      }
    }

    return Array.from(this.nodes.values()).map((node) => ({
      nodeId: node.id,
      vnodes: node.virtualNodes,
      ringOwnershipPercent: Number((((nodeArc.get(node.id) || 0) / RING_SIZE) * 100).toFixed(2)),
      sampleKeyPercent: Number((((sampleHits.get(node.id) || 0) / Math.max(1, sampleCount)) * 100).toFixed(2)),
    }));
  }

  /** Measure fraction of keys that move when adding/removing a node. */
  public static measureRebalanceMovement(
    beforeNodes: RingNodeConfig[],
    afterNodes: RingNodeConfig[],
    sampleCount = 2000
  ): { movedKeys: number; totalKeys: number; movedPercent: number } {
    const ringBefore = new ConsistentHashRing(beforeNodes);
    const ringAfter = new ConsistentHashRing(afterNodes);
    let movedKeys = 0;
    for (let i = 0; i < sampleCount; i++) {
      const key = `rebalance-chunk-${i}`;
      const a = ringBefore.getPrimaryNode(key, false);
      const b = ringAfter.getPrimaryNode(key, false);
      if (a !== b) movedKeys++;
    }
    return {
      movedKeys,
      totalKeys: sampleCount,
      movedPercent: Number(((movedKeys / sampleCount) * 100).toFixed(2)),
    };
  }
}
