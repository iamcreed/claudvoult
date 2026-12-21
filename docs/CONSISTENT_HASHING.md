# Consistent Hashing in CloudVault

## Why Consistent Hashing?
Naive modulo sharding (`hash(chunk) % N`) remaps nearly **100%** of keys whenever a storage node is added or crashes (`N -> N+1` or `N -> N-1`). In a storage system holding large chunks, that triggers catastrophic cluster-wide data migration.

CloudVault implements a **Consistent Hash Ring** (`backend/src/storage/ConsistentHashRing.ts`) over an unsigned 32-bit hash space `[0, 2^32 - 1]`.

## Virtual Nodes (VNodes)
Each physical storage node `nodeId` is projected onto `V = 150` virtual positions along the ring:
```ts
position = SHA256(`${nodeId}#vnode-${i}`).readUInt32BE(0)
```
Virtual nodes solve two classic consistent hashing problems:
1. **Uniformity**: With 3 physical nodes and 150 vnodes each (450 ring points), ring ownership stays balanced around ~33% per node instead of skewing wildly.
2. **Smooth Rebalancing**: When a 4th node joins, it claims ~`1/4` (25%) of keys evenly from existing nodes—without moving the remaining ~75%.

## Replica Placement (`getPreferenceList`)
To place a chunk with replication factor `RF` (e.g., `RF = 2` or `RF = 3`):
1. Compute `pos = hashPosition(chunkHash)`.
2. Binary-search (`O(log(N * V))`) the sorted ring array for the first vnode with `position >= pos` (wrapping around `0`).
3. Walk clockwise, collecting `RF` **distinct physical node IDs**, skipping:
   - Duplicate virtual nodes belonging to an already-selected physical node.
   - Any node marked `OFFLINE` or `simulatedFailure = true` (when `healthyOnly = true`).

## Observed Ring Metrics (from `npm run benchmark`)
- **10,000 preference-list lookups**: `28.36 ms` (~352,000 lookups/sec).
- **Adding a 4th node (`3 -> 4` nodes, 5,000 sample keys)**: `27.08%` keys moved (closely matching the theoretical optimal `25.0%`, vs ~75% with naive `hash % N`).
