import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { MetadataStore } from '../metadata/MetadataStore';
import { ChunkReplicaRecord, StorageNodeRecord } from '../types/domain';
import { StorageClusterManager } from './StorageClusterManager';
import { StorageNodeDriver } from './StorageNodeDriver';

export class ChecksumMismatchError extends Error {
  constructor(public readonly expected: string, public readonly actual: string) {
    super(`Checksum mismatch: expected ${expected}, got ${actual}`);
    this.name = 'ChecksumMismatchError';
  }
}

export class ChunkUnavailableError extends Error {
  constructor(public readonly chunkHash: string) {
    super(`Chunk ${chunkHash} has no healthy verified replicas available`);
    this.name = 'ChunkUnavailableError';
  }
}

export interface StoredChunkResult {
  chunkHash: string;
  sizeBytes: number;
  deduplicated: boolean;
  replicatedToNodes: string[];
  targetReplicationFactor: number;
  underReplicated: boolean;
}

export interface ReadChunkResult {
  data: Buffer;
  servedFromNodeId: string;
  hadFailover: boolean;
  corruptedNodes: string[];
}

export interface ScrubReport {
  chunksChecked: number;
  replicasVerified: number;
  corruptDetected: number;
  missingDetected: number;
  repairedReplicas: number;
  unrecoverableChunks: string[];
}

export class ChunkEngine {
  constructor(
    private readonly metadata: MetadataStore,
    private readonly driver: StorageNodeDriver,
    private readonly cluster: StorageClusterManager
  ) {}

  public static sha256(data: Buffer): string {
    return crypto.createHash('sha256').update(data).digest('hex');
  }

  public static storageKeyForChunk(chunkHash: string): string {
    return `chunks/${chunkHash.slice(0, 2)}/${chunkHash.slice(2, 4)}/${chunkHash}`;
  }

  /**
   * Stores a chunk using content-addressable deduplication and consistent-hash
   * replica placement across healthy storage nodes.
   */
  public async storeChunk(
    data: Buffer,
    expectedHash?: string | null,
    replicationFactor = 2
  ): Promise<StoredChunkResult> {
    const actualHash = ChunkEngine.sha256(data);
    if (expectedHash && expectedHash.toLowerCase() !== actualHash.toLowerCase()) {
      throw new ChecksumMismatchError(expectedHash, actualHash);
    }

    const { isNew } = await this.metadata.upsertChunkIncrementRef(actualHash, data.length);
    const existingReplicas = await this.metadata.listReplicasForChunk(actualHash);
    const nodes = await this.metadata.listStorageNodes();
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));

    const activeHealthyReplicas = existingReplicas.filter((r) => {
      const node = nodeMap.get(r.nodeId);
      return r.status === 'HEALTHY' && node && node.status !== 'OFFLINE' && !node.simulatedFailure;
    });

    if (!isNew && activeHealthyReplicas.length >= replicationFactor) {
      return {
        chunkHash: actualHash,
        sizeBytes: data.length,
        deduplicated: true,
        replicatedToNodes: activeHealthyReplicas.map((r) => r.nodeId),
        targetReplicationFactor: replicationFactor,
        underReplicated: false,
      };
    }

    const alreadyPlaced = new Set(activeHealthyReplicas.map((r) => r.nodeId));
    const needed = Math.max(0, replicationFactor - activeHealthyReplicas.length);
    const targetNodes = await this.cluster.selectPlacementNodes(actualHash, needed, alreadyPlaced);

    const storageKey = ChunkEngine.storageKeyForChunk(actualHash);
    const newlyStoredOn: string[] = [];

    await Promise.all(
      targetNodes.map(async (node) => {
        try {
          await this.driver.putObject(node, storageKey, data);
          await this.metadata.upsertChunkReplica({
            id: uuidv4(),
            chunkHash: actualHash,
            nodeId: node.id,
            storageKey,
            status: 'HEALTHY',
          });
          await this.metadata.updateStorageNode(node.id, {
            usedBytes: node.usedBytes + data.length,
          });
          newlyStoredOn.push(node.id);
        } catch {
          // If one node fails mid-write, remaining healthy nodes still satisfy quorum,
          // and background worker repairs under-replication.
        }
      })
    );

    const totalHealthy = activeHealthyReplicas.length + newlyStoredOn.length;
    if (totalHealthy === 0) {
      throw new Error(`Failed to durably write chunk ${actualHash} to any storage node`);
    }

    const underReplicated = totalHealthy < replicationFactor;
    if (underReplicated) {
      await this.metadata.enqueueJob({
        id: uuidv4(),
        type: 'REPLICATE_CHUNK',
        payload: { chunkHash: actualHash, targetReplicationFactor: replicationFactor },
      });
    }

    return {
      chunkHash: actualHash,
      sizeBytes: data.length,
      deduplicated: !isNew && activeHealthyReplicas.length > 0,
      replicatedToNodes: [...activeHealthyReplicas.map((r) => r.nodeId), ...newlyStoredOn],
      targetReplicationFactor: replicationFactor,
      underReplicated,
    };
  }

  /**
   * Reads a chunk by walking healthy replicas and verifying SHA-256 on read.
   * Automatically fails over if a node is offline or bit-rot corruption is detected.
   */
  public async readChunkWithFallback(chunkHash: string): Promise<ReadChunkResult> {
    const replicas = await this.metadata.listReplicasForChunk(chunkHash);
    const nodes = await this.metadata.listStorageNodes();
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));

    // Prioritize HEALTHY replicas on HEALTHY nodes first, then any remaining replicas as last resort
    const ordered = [...replicas].sort((a, b) => {
      const aOk = a.status === 'HEALTHY' && nodeMap.get(a.nodeId)?.status === 'HEALTHY' ? 0 : 1;
      const bOk = b.status === 'HEALTHY' && nodeMap.get(b.nodeId)?.status === 'HEALTHY' ? 0 : 1;
      return aOk - bOk;
    });

    let attempts = 0;
    const corruptedNodes: string[] = [];

    for (const replica of ordered) {
      const node = nodeMap.get(replica.nodeId);
      if (!node || node.simulatedFailure || node.status === 'OFFLINE') {
        attempts++;
        continue;
      }

      attempts++;
      try {
        const data = await this.driver.getObject(node, replica.storageKey);
        const actualHash = ChunkEngine.sha256(data);
        if (actualHash !== chunkHash) {
          corruptedNodes.push(node.id);
          await this.metadata.updateReplicaStatus(chunkHash, node.id, 'CORRUPT');
          await this.metadata.createAuditLog({
            id: uuidv4(),
            userId: null,
            action: 'CHUNK_CORRUPTION_DETECTED',
            resourceType: 'CHUNK_REPLICA',
            resourceId: `${chunkHash}@${node.id}`,
            details: { expectedHash: chunkHash, actualHash, nodeId: node.id },
            severity: 'ERROR',
          });
          await this.metadata.enqueueJob({
            id: uuidv4(),
            type: 'REPLICATE_CHUNK',
            payload: { chunkHash, targetReplicationFactor: Math.max(2, replicas.length) },
          });
          continue;
        }

        if (replica.status !== 'HEALTHY') {
          await this.metadata.updateReplicaStatus(chunkHash, node.id, 'HEALTHY');
        }

        return {
          data,
          servedFromNodeId: node.id,
          hadFailover: attempts > 1 || corruptedNodes.length > 0,
          corruptedNodes,
        };
      } catch {
        await this.metadata.updateReplicaStatus(chunkHash, node.id, 'MISSING');
      }
    }

    throw new ChunkUnavailableError(chunkHash);
  }

  /**
   * Repairs a single chunk so that it reaches `targetReplicationFactor` healthy
   * verified replicas on healthy nodes.
   */
  public async repairChunk(chunkHash: string, targetReplicationFactor = 2): Promise<{ repaired: number; healthyCount: number }> {
    const replicas = await this.metadata.listReplicasForChunk(chunkHash);
    const nodes = await this.metadata.listStorageNodes();
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));

    const validHealthy = replicas.filter((r) => {
      const n = nodeMap.get(r.nodeId);
      return r.status === 'HEALTHY' && n && !n.simulatedFailure && n.status !== 'OFFLINE';
    });

    if (validHealthy.length >= targetReplicationFactor) {
      return { repaired: 0, healthyCount: validHealthy.length };
    }

    let verifiedData: Buffer;
    try {
      const readRes = await this.readChunkWithFallback(chunkHash);
      verifiedData = readRes.data;
    } catch {
      return { repaired: 0, healthyCount: 0 };
    }

    // Re-query replicas after readChunkWithFallback in case it flagged any corrupt ones
    const refreshedReplicas = await this.metadata.listReplicasForChunk(chunkHash);
    const healthyNodeIds = new Set(
      refreshedReplicas
        .filter((r) => {
          const n = nodeMap.get(r.nodeId);
          return r.status === 'HEALTHY' && n && !n.simulatedFailure && n.status !== 'OFFLINE';
        })
        .map((r) => r.nodeId)
    );

    const needed = Math.max(0, targetReplicationFactor - healthyNodeIds.size);
    if (needed === 0) {
      return { repaired: 0, healthyCount: healthyNodeIds.size };
    }

    // Also allow overwriting CORRUPT replica on a node that is now healthy if needed,
    // or prefer placing on fresh healthy nodes from the hash ring.
    const candidates = await this.cluster.selectPlacementNodes(chunkHash, needed, healthyNodeIds);
    const storageKey = ChunkEngine.storageKeyForChunk(chunkHash);
    let repaired = 0;

    for (const targetNode of candidates) {
      try {
        await this.driver.putObject(targetNode, storageKey, verifiedData);
        await this.metadata.upsertChunkReplica({
          id: uuidv4(),
          chunkHash,
          nodeId: targetNode.id,
          storageKey,
          status: 'HEALTHY',
        });
        await this.metadata.updateStorageNode(targetNode.id, {
          usedBytes: targetNode.usedBytes + verifiedData.length,
        });
        repaired++;
      } catch {
        // skip unreachable
      }
    }

    if (repaired > 0) {
      await this.metadata.createAuditLog({
        id: uuidv4(),
        userId: null,
        action: 'CHUNK_REPLICA_REPAIRED',
        resourceType: 'CHUNK',
        resourceId: chunkHash,
        details: { repairedCount: repaired, newHealthyCount: healthyNodeIds.size + repaired },
        severity: 'INFO',
      });
    }

    return { repaired, healthyCount: healthyNodeIds.size + repaired };
  }

  /**
   * Integrity scrubber: verifies every replica's actual bytes against SHA-256
   * and triggers repairs for missing or corrupted replicas.
   */
  public async scrubClusterIntegrity(targetReplicationFactor = 2): Promise<ScrubReport> {
    const chunks = await this.metadata.listAllChunks();
    const nodes = await this.metadata.listStorageNodes();
    const nodeMap = new Map<string, StorageNodeRecord>(nodes.map((n) => [n.id, n]));

    let replicasVerified = 0;
    let corruptDetected = 0;
    let missingDetected = 0;
    let repairedReplicas = 0;
    const unrecoverableChunks: string[] = [];

    for (const chunk of chunks) {
      const replicas: ChunkReplicaRecord[] = await this.metadata.listReplicasForChunk(chunk.hash);
      let healthyForChunk = 0;

      for (const replica of replicas) {
        const node = nodeMap.get(replica.nodeId);
        if (!node || node.simulatedFailure || node.status === 'OFFLINE') {
          if (replica.status === 'HEALTHY') {
            await this.metadata.updateReplicaStatus(chunk.hash, replica.nodeId, 'MISSING');
            missingDetected++;
          }
          continue;
        }

        try {
          const bytes = await this.driver.getObject(node, replica.storageKey);
          const actualHash = ChunkEngine.sha256(bytes);
          if (actualHash !== chunk.hash) {
            corruptDetected++;
            await this.metadata.updateReplicaStatus(chunk.hash, replica.nodeId, 'CORRUPT');
            await this.metadata.createAuditLog({
              id: uuidv4(),
              userId: null,
              action: 'SCRUB_CORRUPTION_DETECTED',
              resourceType: 'CHUNK_REPLICA',
              resourceId: `${chunk.hash}@${node.id}`,
              details: { expectedHash: chunk.hash, actualHash },
              severity: 'ERROR',
            });
          } else {
            replicasVerified++;
            healthyForChunk++;
            await this.metadata.updateReplicaStatus(chunk.hash, replica.nodeId, 'HEALTHY', new Date());
          }
        } catch {
          missingDetected++;
          await this.metadata.updateReplicaStatus(chunk.hash, replica.nodeId, 'MISSING');
        }
      }

      if (healthyForChunk < targetReplicationFactor) {
        const repairRes = await this.repairChunk(chunk.hash, targetReplicationFactor);
        repairedReplicas += repairRes.repaired;
        if (repairRes.healthyCount === 0) {
          unrecoverableChunks.push(chunk.hash);
        }
      }
    }

    await this.metadata.createAuditLog({
      id: uuidv4(),
      userId: null,
      action: 'INTEGRITY_SCRUB_COMPLETED',
      resourceType: 'CLUSTER',
      resourceId: 'all',
      details: {
        chunksChecked: chunks.length,
        replicasVerified,
        corruptDetected,
        missingDetected,
        repairedReplicas,
      },
      severity: corruptDetected > 0 || unrecoverableChunks.length > 0 ? 'WARN' : 'INFO',
    });

    return {
      chunksChecked: chunks.length,
      replicasVerified,
      corruptDetected,
      missingDetected,
      repairedReplicas,
      unrecoverableChunks,
    };
  }

  /** Chaos helper for testing and live simulation: corrupts a specific chunk replica on a node. */
  public async simulateBitRot(chunkHash: string, nodeId: string, actorUserId?: string): Promise<void> {
    const node = await this.metadata.findStorageNodeById(nodeId);
    if (!node) throw new Error(`Storage node not found: ${nodeId}`);
    const key = ChunkEngine.storageKeyForChunk(chunkHash);
    await this.driver.corruptObjectForSimulation(node, key);

    await this.metadata.createAuditLog({
      id: uuidv4(),
      userId: actorUserId || null,
      action: 'BIT_ROT_SIMULATED',
      resourceType: 'CHUNK_REPLICA',
      resourceId: `${chunkHash}@${nodeId}`,
      details: { nodeId, chunkHash },
      severity: 'WARN',
    });
  }

  /** Garbage collect chunks whose refCount reached 0 after permanent file deletion. */
  public async garbageCollectUnreferencedChunks(candidateHashes: string[]): Promise<number> {
    let removed = 0;
    const nodes = await this.metadata.listStorageNodes();
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));

    for (const hash of candidateHashes) {
      const chunk = await this.metadata.findChunkByHash(hash);
      if (!chunk || chunk.refCount > 0) continue;
      const replicas = await this.metadata.listReplicasForChunk(hash);
      for (const r of replicas) {
        const node = nodeMap.get(r.nodeId);
        if (node) {
          await this.driver.deleteObject(node, r.storageKey).catch(() => {});
          await this.metadata.updateStorageNode(node.id, {
            usedBytes: Math.max(0, node.usedBytes - chunk.sizeBytes),
          });
        }
      }
      const deleted = await this.metadata.deleteChunkIfUnreferenced(hash);
      if (deleted) removed++;
    }
    return removed;
  }
}
