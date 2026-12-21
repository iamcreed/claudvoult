import { v4 as uuidv4 } from 'uuid';
import { config } from '../config/env';
import { MetadataStore } from '../metadata/MetadataStore';
import { NodeStatus, StorageNodeRecord } from '../types/domain';
import { ConsistentHashRing, RingDistributionStat } from './ConsistentHashRing';
import { StorageNodeDriver } from './StorageNodeDriver';

export class StorageClusterManager {
  private ring: ConsistentHashRing = new ConsistentHashRing();

  constructor(
    private readonly metadata: MetadataStore,
    private readonly driver: StorageNodeDriver
  ) {}

  public async initDefaultCluster(): Promise<void> {
    let nodes = await this.metadata.listStorageNodes();
    if (nodes.length === 0) {
      const defaults = [
        {
          id: 'node-alpha',
          name: 'Vault Node Alpha (Primary East)',
          endpoint: config.minio.endpoint,
          bucket: 'cloudvault-node-alpha',
          region: 'us-east-1',
          capacityBytes: 50 * 1024 * 1024 * 1024, // 50 GB
          virtualNodes: 150,
        },
        {
          id: 'node-beta',
          name: 'Vault Node Beta (Replica West)',
          endpoint: process.env.MINIO_ENDPOINT_BETA || config.minio.endpoint,
          bucket: 'cloudvault-node-beta',
          region: 'us-west-2',
          capacityBytes: 50 * 1024 * 1024 * 1024,
          virtualNodes: 150,
        },
        {
          id: 'node-gamma',
          name: 'Vault Node Gamma (Replica EU)',
          endpoint: process.env.MINIO_ENDPOINT_GAMMA || config.minio.endpoint,
          bucket: 'cloudvault-node-gamma',
          region: 'eu-central-1',
          capacityBytes: 50 * 1024 * 1024 * 1024,
          virtualNodes: 150,
        },
      ];

      for (const d of defaults) {
        const node = await this.metadata.upsertStorageNode({
          ...d,
          status: 'HEALTHY',
          usedBytes: 0,
          latencyMs: 4,
          simulatedFailure: false,
        });
        await this.driver.ensureNodeReady(node).catch(() => {});
      }
      nodes = await this.metadata.listStorageNodes();
    } else {
      for (const n of nodes) {
        if (!n.simulatedFailure) {
          await this.driver.ensureNodeReady(n).catch(() => {});
        }
      }
    }

    await this.syncRingFromStore();
  }

  public async syncRingFromStore(): Promise<void> {
    const nodes = await this.metadata.listStorageNodes();
    const ring = new ConsistentHashRing(
      nodes.map((n) => ({
        id: n.id,
        virtualNodes: n.virtualNodes,
        healthy: n.status !== 'OFFLINE' && !n.simulatedFailure,
      }))
    );
    this.ring = ring;
  }

  public getRing(): ConsistentHashRing {
    return this.ring;
  }

  public async registerNode(input: {
    id: string;
    name: string;
    endpoint?: string;
    bucket?: string;
    region?: string;
    capacityBytes?: number;
    virtualNodes?: number;
    actorUserId?: string;
  }): Promise<StorageNodeRecord> {
    const node = await this.metadata.upsertStorageNode({
      id: input.id,
      name: input.name,
      endpoint: input.endpoint || config.minio.endpoint,
      bucket: input.bucket || `cloudvault-${input.id}`,
      region: input.region || 'us-east-1',
      status: 'HEALTHY',
      capacityBytes: input.capacityBytes || 50 * 1024 * 1024 * 1024,
      usedBytes: 0,
      virtualNodes: input.virtualNodes || 150,
      latencyMs: 5,
      simulatedFailure: false,
    });
    await this.driver.ensureNodeReady(node);
    await this.syncRingFromStore();

    await this.metadata.createAuditLog({
      id: uuidv4(),
      userId: input.actorUserId || null,
      action: 'NODE_REGISTERED',
      resourceType: 'STORAGE_NODE',
      resourceId: node.id,
      details: { name: node.name, virtualNodes: node.virtualNodes, region: node.region },
      severity: 'INFO',
    });

    return node;
  }

  public async deregisterNode(nodeId: string, actorUserId?: string): Promise<void> {
    await this.metadata.deleteStorageNode(nodeId);
    await this.syncRingFromStore();
    await this.metadata.createAuditLog({
      id: uuidv4(),
      userId: actorUserId || null,
      action: 'NODE_DEREGISTERED',
      resourceType: 'STORAGE_NODE',
      resourceId: nodeId,
      details: {},
      severity: 'WARN',
    });
  }

  public async simulateNodeFailure(nodeId: string, actorUserId?: string): Promise<StorageNodeRecord> {
    const existing = await this.metadata.findStorageNodeById(nodeId);
    if (!existing) throw new Error(`Storage node not found: ${nodeId}`);

    const updated = await this.metadata.updateStorageNode(nodeId, {
      status: 'OFFLINE',
      simulatedFailure: true,
      latencyMs: -1,
    });

    this.ring.setNodeHealth(nodeId, false);

    // Mark replicas on this node as MISSING until node recovers or data is re-replicated
    const replicas = await this.metadata.listReplicasForNode(nodeId);
    for (const r of replicas) {
      if (r.status === 'HEALTHY') {
        await this.metadata.updateReplicaStatus(r.chunkHash, nodeId, 'MISSING');
      }
    }

    await this.metadata.createAuditLog({
      id: uuidv4(),
      userId: actorUserId || null,
      action: 'NODE_FAILURE_SIMULATED',
      resourceType: 'STORAGE_NODE',
      resourceId: nodeId,
      details: { affectedReplicas: replicas.length },
      severity: 'ERROR',
    });

    await this.metadata.enqueueJob({
      id: uuidv4(),
      type: 'RECOVER_NODE',
      payload: { failedNodeId: nodeId, triggeredAt: new Date().toISOString() },
    });

    return updated;
  }

  public async recoverNode(nodeId: string, actorUserId?: string): Promise<StorageNodeRecord> {
    const existing = await this.metadata.findStorageNodeById(nodeId);
    if (!existing) throw new Error(`Storage node not found: ${nodeId}`);

    const cleared = await this.metadata.updateStorageNode(nodeId, {
      simulatedFailure: false,
      status: 'HEALTHY',
      lastHeartbeatAt: new Date(),
    });
    await this.driver.ensureNodeReady(cleared);
    const ping = await this.driver.ping(cleared);

    const updated = await this.metadata.updateStorageNode(nodeId, {
      status: ping.ok ? 'HEALTHY' : 'DEGRADED',
      latencyMs: ping.latencyMs,
      lastHeartbeatAt: new Date(),
    });

    await this.syncRingFromStore();

    await this.metadata.createAuditLog({
      id: uuidv4(),
      userId: actorUserId || null,
      action: 'NODE_RECOVERED',
      resourceType: 'STORAGE_NODE',
      resourceId: nodeId,
      details: { latencyMs: ping.latencyMs },
      severity: 'INFO',
    });

    return updated;
  }

  public async runHealthChecks(): Promise<StorageNodeRecord[]> {
    const nodes = await this.metadata.listStorageNodes();
    const results: StorageNodeRecord[] = [];
    for (const n of nodes) {
      if (n.simulatedFailure) {
        if (n.status !== 'OFFLINE') {
          results.push(await this.metadata.updateStorageNode(n.id, { status: 'OFFLINE' }));
        } else {
          results.push(n);
        }
        continue;
      }

      const ping = await this.driver.ping(n);
      const nextStatus: NodeStatus = ping.ok ? (ping.latencyMs > 500 ? 'DEGRADED' : 'HEALTHY') : 'OFFLINE';
      const updated = await this.metadata.updateStorageNode(n.id, {
        status: nextStatus,
        latencyMs: ping.latencyMs,
        lastHeartbeatAt: new Date(),
      });
      results.push(updated);
    }
    await this.syncRingFromStore();
    return results;
  }

  public async selectPlacementNodes(
    chunkHash: string,
    replicationFactor: number,
    excludeNodeIds?: Set<string>
  ): Promise<StorageNodeRecord[]> {
    await this.syncRingFromStore();
    const chosenIds = this.ring.getPreferenceList(chunkHash, replicationFactor, {
      healthyOnly: true,
      excludeNodeIds,
    });
    const allNodes = await this.metadata.listStorageNodes();
    const nodeMap = new Map(allNodes.map((n) => [n.id, n]));
    return chosenIds.map((id) => nodeMap.get(id)!).filter(Boolean);
  }

  public async getTopologyOverview(): Promise<{
    nodes: StorageNodeRecord[];
    ringDistribution: RingDistributionStat[];
    totalVirtualNodes: number;
    healthyNodeCount: number;
  }> {
    await this.syncRingFromStore();
    const nodes = await this.metadata.listStorageNodes();
    const ringDistribution = this.ring.getDistributionStats(2000);
    return {
      nodes,
      ringDistribution,
      totalVirtualNodes: nodes.reduce((s, n) => s + n.virtualNodes, 0),
      healthyNodeCount: nodes.filter((n) => n.status === 'HEALTHY' && !n.simulatedFailure).length,
    };
  }
}
