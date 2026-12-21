# Entity-Relationship Diagram (ER Diagram)

CloudVault's relational metadata schema is defined in `backend/prisma/schema.prisma` (PostgreSQL) and mirrored 1:1 in `backend/src/metadata/SqliteMetadataStore.ts` for standalone execution.

```mermaid
erDiagram
  User ||--o{ Folder : owns
  User ||--o{ File : owns
  User ||--o{ FileVersion : creates
  User ||--o{ UploadSession : initiates
  User ||--o{ AuditLog : triggers

  Folder ||--o{ Folder : contains
  Folder ||--o{ File : contains

  File ||--o{ FileVersion : has
  File ||--o{ FileShare : has

  FileVersion ||--o{ FileVersionChunk : ordered_chunks
  Chunk ||--o{ FileVersionChunk : referenced_by
  Chunk ||--o{ ChunkReplica : stored_as
  StorageNode ||--o{ ChunkReplica : hosts

  UploadSession ||--o{ UploadChunkRecord : tracks

  User {
    uuid id PK
    string email UK
    string name
    enum role
    bigint storageQuotaBytes
  }
  File {
    uuid id PK
    string name
    uuid ownerId FK
    uuid folderId FK
    uuid currentVersionId
    boolean isPrivate
    boolean isDeleted
    int replicationFactor
  }
  FileVersion {
    uuid id PK
    uuid fileId FK
    int versionNumber
    bigint sizeBytes
    string sha256Hash
    int totalChunks
  }
  Chunk {
    string hash PK
    int sizeBytes
    int refCount
  }
  StorageNode {
    string id PK
    string name
    string endpoint
    string bucket
    enum status
    int virtualNodes
    boolean simulatedFailure
  }
  ChunkReplica {
    uuid id PK
    string chunkHash FK
    string nodeId FK
    string storageKey
    enum status
  }
  UploadSession {
    uuid id PK
    uuid userId FK
    string filename
    bigint totalSizeBytes
    int totalChunks
    enum status
    datetime expiresAt
  }
  FileShare {
    uuid id PK
    uuid fileId FK
    uuid sharedWithUserId FK
    string shareToken UK
    enum permission
    int maxDownloads
    int downloadCount
    boolean isRevoked
  }
```
