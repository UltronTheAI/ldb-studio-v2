import { describe, it } from "node:test";
import assert from "node:assert";
import type { StudioTab, QueryHistoryItem, SavedQueryDraft } from "../lib/studio/workspace-types";
import type { CollectionIndexDefinition } from "@liorandb/driver";
import {
  saveTabsToStorage,
  loadSavedTabs,
  saveQueryHistoryItem,
  loadQueryHistory,
  saveQueryDraftToStorage,
  loadSavedQueryDrafts,
  removeQueryDraftFromStorage,
  clearQueryHistory,
  saveWorkspaceMetadata,
  loadWorkspaceMetadata,
  createWorkspaceStorageScope,
} from "../lib/studio/workspace-storage";

describe("LioranDB Studio IDE Workspace & State Management", () => {
  // In-memory mock for localStorage in Node test environment
  const mockStorage: Record<string, string> = {};
  const mockLocalStorage = {
    getItem: (key: string) => mockStorage[key] ?? null,
    setItem: (key: string, value: string) => {
      mockStorage[key] = value;
    },
    removeItem: (key: string) => {
      delete mockStorage[key];
    },
    clear: () => {
      for (const k of Object.keys(mockStorage)) delete mockStorage[k];
    },
  };

  if (typeof globalThis.localStorage === "undefined") {
    Object.defineProperty(globalThis, "localStorage", {
      value: mockLocalStorage,
      writable: true,
      configurable: true,
    });
  }

  if (typeof (globalThis as { window?: unknown }).window === "undefined") {
    Object.defineProperty(globalThis, "window", {
      value: globalThis,
      writable: true,
      configurable: true,
    });
  }

  describe("Workspace Tabs Sanitization & Persistence", () => {
    it("strips heavy document buffers when persisting collection tabs", () => {
      mockLocalStorage.clear();

      const tabsToSave: StudioTab[] = [
        {
          id: "tab-col-1",
          title: "orders",
          type: "collection",
          database: "app_db",
          collection: "orders",
          isDirty: false,
          collectionState: {
            subTab: "documents",
            viewMode: "table",
            filter: '{"status": "shipped"}',
            projection: '{"_id": 1, "status": 1}',
            sort: '{"createdAt": -1}',
            limit: 50,
            skip: 0,
            page: 1,
            pageSize: 50,
            totalDocuments: 1250,
            documents: [
              { _id: "order-1", status: "shipped", total: 99.95 },
              { _id: "order-2", status: "shipped", total: 42.0 },
            ],
            indexes: [{ name: "_id_", fields: [{ field: "_id", direction: "asc" }] } as unknown as CollectionIndexDefinition],
          },
        },
      ];

      saveTabsToStorage(tabsToSave);

      const loadedTabs = loadSavedTabs();
      assert.strictEqual(loadedTabs.length, 1);
      assert.strictEqual(loadedTabs[0].id, "tab-col-1");
      assert.strictEqual(loadedTabs[0].title, "orders");
      assert.strictEqual(loadedTabs[0].collectionState?.filter, '{"status": "shipped"}');
      assert.strictEqual(loadedTabs[0].collectionState?.totalDocuments, 1250);

      // Verify documents were sanitized and stripped from persistence
      assert.strictEqual(loadedTabs[0].collectionState?.documents.length, 0);
    });

    it("strips query results buffers from query tabs when persisting", () => {
      mockLocalStorage.clear();

      const queryTab: StudioTab = {
        id: "tab-query-1",
        title: "Active Users Query",
        type: "query",
        database: "app_db",
        collection: "users",
        queryState: {
          queryName: "Active Users Query",
          database: "app_db",
          collection: "users",
          queryMode: "find",
          filter: '{"active": true}',
          projection: "",
          sort: '{"lastLogin": -1}',
          limit: 20,
          skip: 0,
          rawJson: "{}",
          results: [
            { _id: "u-1", name: "Alice", active: true },
            { _id: "u-2", name: "Bob", active: true },
          ],
          resultCount: 2,
          viewMode: "json",
        },
      };

      saveTabsToStorage([queryTab]);
      const loaded = loadSavedTabs();
      assert.strictEqual(loaded.length, 1);
      assert.strictEqual(loaded[0].queryState?.results, null);
      assert.strictEqual(loaded[0].queryState?.filter, '{"active": true}');
    });

    it("persists query mutation modes and documents json safely", () => {
      mockLocalStorage.clear();

      const insertTab: StudioTab = {
        id: "tab-query-insert",
        title: "Insert Batch",
        type: "query",
        database: "store",
        collection: "items",
        queryState: {
          queryName: "Insert Batch",
          database: "store",
          collection: "items",
          queryMode: "insertMany",
          filter: "{}",
          projection: "",
          sort: "",
          limit: 50,
          skip: 0,
          rawJson: "{}",
          insertManyDocsJson: '[{"name": "Item 1"}]',
          results: [{ _id: "item-1", name: "Item 1" }],
          resultCount: 1,
          viewMode: "table",
        },
      };

      saveTabsToStorage([insertTab]);
      const loaded = loadSavedTabs();
      assert.strictEqual(loaded.length, 1);
      assert.strictEqual(loaded[0].queryState?.queryMode, "insertMany");
      assert.strictEqual(loaded[0].queryState?.insertManyDocsJson, '[{"name": "Item 1"}]');
      assert.strictEqual(loaded[0].queryState?.results, null);
    });
  });

  describe("Query History Management", () => {
    it("persists execution history and caps maximum records to 50", () => {
      mockLocalStorage.clear();

      const items: QueryHistoryItem[] = [];
      for (let i = 0; i < 60; i++) {
        items.push({
          id: `hist-${i}`,
          timestamp: Date.now() + i,
          database: "analytics",
          collection: "events",
          type: "find",
          querySummary: `find({"event": "click_${i}"})`,
          durationMs: 12 + (i % 5),
          documentCount: 10,
          success: true,
        });
      }

      for (const item of items) {
        saveQueryHistoryItem(item);
      }
      const loaded = loadQueryHistory();
      assert.strictEqual(loaded.length, 50);
      assert.strictEqual(loaded[0].id, "hist-59");
    });

    it("allows clearing history cleanly", () => {
      clearQueryHistory();
      const loaded = loadQueryHistory();
      assert.strictEqual(loaded.length, 0);
    });

    it("records insert and delete operations in query history", () => {
      mockLocalStorage.clear();

      saveQueryHistoryItem({
        id: "hist-insert-1",
        timestamp: Date.now(),
        database: "store",
        collection: "items",
        type: "insert",
        querySummary: "insertOne({ name: 'Apple' })",
        durationMs: 8,
        documentCount: 1,
        success: true,
      });

      saveQueryHistoryItem({
        id: "hist-delete-1",
        timestamp: Date.now() + 1,
        database: "store",
        collection: "items",
        type: "delete",
        querySummary: "deleteOne({ _id: 'item-1' })",
        durationMs: 4,
        documentCount: 1,
        success: true,
      });

      const loaded = loadQueryHistory();
      assert.strictEqual(loaded.length, 2);
      assert.strictEqual(loaded[0].type, "delete");
      assert.strictEqual(loaded[1].type, "insert");
    });
  });

  describe("Saved Query Drafts Management", () => {
    it("restores exact query drafts after reconnecting to the same connection", () => {
      mockLocalStorage.clear();
      const connectionScope = createWorkspaceStorageScope({
        principalId: "user-1",
        username: "admin",
        host: "cx01.db.liorandb.com",
        port: 443,
        protocol: "liorandb",
        tls: true,
      });
      const reconnectScope = createWorkspaceStorageScope({
        principalId: "user-1",
        username: "admin",
        host: "cx01.db.liorandb.com",
        port: 443,
        protocol: "liorandb",
        tls: true,
      });
      const otherConnectionScope = createWorkspaceStorageScope({
        principalId: "user-1",
        username: "admin",
        host: "cx02.db.liorandb.com",
        port: 443,
        protocol: "liorandb",
        tls: true,
      });
      const draft: SavedQueryDraft = {
        id: "draft-exact",
        name: "Revenue filter",
        database: "billing",
        collection: "invoices",
        type: "find",
        content: '{"status":"paid","total":{"$gte":100}}',
        updatedAt: 123,
      };

      saveQueryDraftToStorage(draft, connectionScope);
      assert.deepEqual(loadSavedQueryDrafts(reconnectScope), [draft]);
      assert.deepEqual(loadSavedQueryDrafts(otherConnectionScope), []);
    });

    it("saves, retrieves, updates, and deletes drafts", () => {
      mockLocalStorage.clear();

      const draft: SavedQueryDraft = {
        id: "draft-1",
        name: "Monthly Revenue Aggregation",
        database: "finance",
        collection: "invoices",
        type: "aggregate",
        content: '[{ "$match": { "paid": true } }]',
        updatedAt: Date.now(),
      };

      saveQueryDraftToStorage(draft);
      let drafts = loadSavedQueryDrafts();
      assert.strictEqual(drafts.length, 1);
      assert.strictEqual(drafts[0].name, "Monthly Revenue Aggregation");

      // Update existing draft
      saveQueryDraftToStorage({
        ...draft,
        content: '[{ "$match": { "paid": true, "year": 2026 } }]',
      });
      drafts = loadSavedQueryDrafts();
      assert.strictEqual(drafts.length, 1);
      assert.ok(drafts[0].content.includes("2026"));

      // Remove draft
      removeQueryDraftFromStorage("draft-1");
      drafts = loadSavedQueryDrafts();
      assert.strictEqual(drafts.length, 0);
    });
  });

  describe("Workspace Metadata & Active View Persistence", () => {
    it("persists and restores active tab, active activity, and expanded databases", () => {
      mockLocalStorage.clear();

      saveWorkspaceMetadata({
        activeTabId: "tab-col-orders",
        activeActivity: "cluster",
        sidebarWidth: 320,
        isSidebarCollapsed: false,
        expandedDatabases: ["production", "analytics"],
      });

      const meta = loadWorkspaceMetadata();
      assert.strictEqual(meta.activeTabId, "tab-col-orders");
      assert.strictEqual(meta.activeActivity, "cluster");
      assert.strictEqual(meta.sidebarWidth, 320);
      assert.strictEqual(meta.isSidebarCollapsed, false);
      assert.deepStrictEqual(meta.expandedDatabases, ["production", "analytics"]);
    });
  });
});
