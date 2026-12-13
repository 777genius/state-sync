import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { createIndexedDBBackend } from '../../src/storage/indexed-db';

type Revision = string & { readonly __brand: 'Revision' };
const r = (v: string) => v as Revision;

// Each test uses unique db names to avoid conflicts
let testCounter = 0;
const uniqueDbName = (base: string) => `${base}-${++testCounter}-${Date.now()}`;

describe('createIndexedDBBackend', () => {
  it('saves and loads snapshot', async () => {
    const storage = createIndexedDBBackend<string>({
      dbName: uniqueDbName('test-db'),
      storeName: 'snapshots',
    });

    await storage.save({ revision: r('1'), data: 'hello' });

    const loaded = await storage.load();

    expect(loaded).not.toBeNull();
    expect(loaded?.revision).toBe('1');
    expect(loaded?.data).toBe('hello');
  });

  it('returns null when no snapshot exists', async () => {
    const storage = createIndexedDBBackend<string>({
      dbName: uniqueDbName('empty-db'),
      storeName: 'snapshots',
    });

    const loaded = await storage.load();

    expect(loaded).toBeNull();
  });

  it('overwrites previous snapshot', async () => {
    const storage = createIndexedDBBackend<string>({
      dbName: uniqueDbName('overwrite-db'),
      storeName: 'snapshots',
    });

    await storage.save({ revision: r('1'), data: 'first' });
    await storage.save({ revision: r('2'), data: 'second' });

    const loaded = await storage.load();

    expect(loaded?.revision).toBe('2');
    expect(loaded?.data).toBe('second');
  });

  it('clears stored snapshot', async () => {
    const storage = createIndexedDBBackend<string>({
      dbName: uniqueDbName('clear-db'),
      storeName: 'snapshots',
    });

    await storage.save({ revision: r('1'), data: 'hello' });
    await storage.clear?.();

    const loaded = await storage.load();

    expect(loaded).toBeNull();
  });

  it('uses custom record key', async () => {
    const dbName = uniqueDbName('multi-key-db');

    const storage1 = createIndexedDBBackend<string>({
      dbName,
      storeName: 'snapshots',
      recordKey: 'key1',
    });

    const storage2 = createIndexedDBBackend<string>({
      dbName,
      storeName: 'snapshots',
      recordKey: 'key2',
    });

    await storage1.save({ revision: r('1'), data: 'data1' });
    await storage2.save({ revision: r('2'), data: 'data2' });

    const loaded1 = await storage1.load();
    const loaded2 = await storage2.load();

    expect(loaded1?.data).toBe('data1');
    expect(loaded2?.data).toBe('data2');
  });

  it('handles complex data types', async () => {
    interface ComplexData {
      name: string;
      items: number[];
      nested: { value: boolean };
    }

    const storage = createIndexedDBBackend<ComplexData>({
      dbName: uniqueDbName('complex-db'),
      storeName: 'snapshots',
    });

    const data: ComplexData = {
      name: 'test',
      items: [1, 2, 3],
      nested: { value: true },
    };

    await storage.save({ revision: r('1'), data });

    const loaded = await storage.load();

    expect(loaded?.data).toEqual(data);
  });

  it('reuses database connection', async () => {
    const storage = createIndexedDBBackend<string>({
      dbName: uniqueDbName('reuse-db'),
      storeName: 'snapshots',
    });

    // Multiple operations should reuse connection
    await storage.save({ revision: r('1'), data: 'first' });
    await storage.load();
    await storage.save({ revision: r('2'), data: 'second' });
    await storage.load();
    await storage.clear?.();

    const loaded = await storage.load();
    expect(loaded).toBeNull();
  });
});

describe('IndexedDB write completion', () => {
  it('rolls back the first put when a later put throws synchronously', async () => {
    const storage = createIndexedDBBackend<string>({
      dbName: uniqueDbName('abort-synchronous'),
      storeName: 'snapshots',
    });
    const original = {
      snapshot: { revision: r('1'), data: 'before' },
      metadata: { savedAt: 1, schemaVersion: 1, sizeBytes: 6, compressed: false },
    };
    await storage.saveWithMetadata(original);
    // The first put can be scheduled before IndexedDB rejects the second
    // non-cloneable value. The earlier put must not commit alone.
    const invalidMetadata = { ...original.metadata, nonCloneable: () => 'invalid' };
    await expect(
      storage.saveWithMetadata({
        snapshot: { revision: r('2'), data: 'after' },
        metadata: invalidMetadata,
      }),
    ).rejects.toMatchObject({ name: 'DataCloneError' });
    expect(await storage.loadWithMetadata()).toEqual(original);
  });

  it('does not acknowledge save when a successful put is followed by abort', async () => {
    const dbName = uniqueDbName('abort-save');
    const storage = createIndexedDBBackend<string>({ dbName, storeName: 'snapshots' });
    await storage.save({ revision: r('1'), data: 'before' });

    const put = IDBObjectStore.prototype.put;
    let successfulRequests = 0;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore['put']>
    ) {
      const request = put.apply(this, args);
      if (this.transaction.db.name === dbName) {
        request.addEventListener('success', () => {
          successfulRequests++;
          this.transaction.abort();
        });
      }
      return request;
    });
    try {
      await expect(storage.save({ revision: r('2'), data: 'after' })).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(successfulRequests).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(await storage.load()).toEqual({ revision: r('1'), data: 'before' });
  });

  it.each(['saveWithMetadata', 'clear'] as const)(
    'does not acknowledge %s when both requests succeed before the transaction aborts',
    async (operation) => {
      const dbName = uniqueDbName('abort-pair');
      const storage = createIndexedDBBackend<string>({ dbName, storeName: 'snapshots' });
      const original = {
        snapshot: { revision: r('1'), data: 'before' },
        metadata: { savedAt: 1, schemaVersion: 1, sizeBytes: 6, compressed: false },
      };
      await storage.saveWithMetadata(original);
      let successfulRequests = 0;
      const observe = (transaction: IDBTransaction, request: IDBRequest) => {
        if (transaction.db.name === dbName) {
          request.addEventListener('success', () => {
            successfulRequests++;
            if (successfulRequests === 2) {
              transaction.abort();
            }
          });
        }
        return request;
      };
      const put = IDBObjectStore.prototype.put;
      const remove = IDBObjectStore.prototype.delete;
      const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        ...args: Parameters<IDBObjectStore['put']>
      ) {
        const request = put.apply(this, args);
        observe(this.transaction, request);
        return request;
      });
      const deleteSpy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (
        this: IDBObjectStore,
        ...args: Parameters<IDBObjectStore['delete']>
      ) {
        const request = remove.apply(this, args);
        observe(this.transaction, request);
        return request;
      });
      try {
        const pending =
          operation === 'clear'
            ? storage.clear?.()
            : storage.saveWithMetadata({
                snapshot: { revision: r('2'), data: 'after' },
                metadata: { ...original.metadata, savedAt: 2 },
              });
        expect(pending).toBeDefined();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        expect(successfulRequests).toBe(2);
      } finally {
        putSpy.mockRestore();
        deleteSpy.mockRestore();
      }
      expect(await storage.loadWithMetadata()).toEqual(original);
    },
  );
});
