"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  ActivitySection,
  InitialStudioContext,
  QueryHistoryItem,
  SavedQueryDraft,
  StudioTab,
} from "./workspace-types";
import {
  clearWorkspaceState,
  clearQueryHistory,
  hasSavedTabs,
  loadQueryHistory,
  loadSavedQueryDrafts,
  loadSavedTabs,
  loadWorkspaceMetadata,
  removeQueryDraftFromStorage,
  saveQueryDraftToStorage,
  saveQueryHistoryItem,
  saveTabsToStorage,
  saveWorkspaceMetadata,
  createWorkspaceStorageScope,
  type WorkspaceStorageScope,
} from "./workspace-storage";
import { StudioDataClient } from "./data-client";

export interface WorkspaceContextValue {
  initialContext: InitialStudioContext;
  isLocalMode: boolean;
  tabs: StudioTab[];
  activeTab: StudioTab | undefined;
  activeTabId: string;
  activeActivity: ActivitySection;
  sidebarWidth: number;
  isSidebarCollapsed: boolean;
  expandedDatabases: Record<string, boolean>;
  searchExplorerQuery: string;
  statusMessage: { text: string; tone: "info" | "success" | "error" } | null;
  lastExecutionDurationMs: number | null;
  history: QueryHistoryItem[];
  savedDrafts: SavedQueryDraft[];
  isCommandPaletteOpen: boolean;
  databases: string[];
  collectionsMap: Record<string, string[]>;
  collectionsLoading: Record<string, boolean>;
  isExplorerLoading: boolean;
  databaseScope: InitialStudioContext["databaseScope"];
  isFreeSharedHosting: boolean;
  databaseCapabilityVerified: boolean;
  databaseDiscoveryVerified: boolean;
  clusterAdministrationVerified: boolean;
  databaseManagementAllowed: boolean;
  databaseCreateAllowed: boolean;
  databaseDropAllowed: boolean;
  capabilities: InitialStudioContext["capabilities"];
  canUseClusterAdministration: boolean;
  canUseDatabaseAdministration: boolean;
  dataClient: StudioDataClient;

  // Actions
  openCollectionTab: (database: string, collection: string) => void;
  openQueryTab: (database?: string, collection?: string, initialFilter?: string) => void;
  openAggregationTab: (database?: string, collection?: string) => void;
  openIndexesTab: (database: string, collection: string) => void;
  openOverviewTab: () => void;
  openClusterTab: () => void;
  openAdminTab: (
    subSection: "users" | "roles" | "backups" | "settings",
    settingsPane?: "general" | "cors" | "performance" | "limits" | "backups",
  ) => void;
  closeTab: (id: string) => void;
  closeOtherTabs: (id: string) => void;
  closeTabsToRight: (id: string) => void;
  closeAllTabs: () => void;
  reopenClosedTab: () => void;
  setActiveTab: (id: string) => void;
  updateTabState: (id: string, partial: Partial<StudioTab>) => void;
  reorderTabs: (startIndex: number, endIndex: number) => void;
  toggleSidebar: () => void;
  setSidebarWidth: (width: number) => void;
  setActiveActivity: (activity: ActivitySection) => void;
  toggleDatabaseExpanded: (db: string) => void;
  loadDatabases: (force?: boolean) => Promise<void>;
  loadDatabaseCollections: (db: string, force?: boolean) => Promise<boolean>;
  setSearchExplorerQuery: (query: string) => void;
  setStatusMessage: (msg: { text: string; tone: "info" | "success" | "error" } | null) => void;
  setLastExecutionDurationMs: (ms: number | null) => void;
  addQueryHistory: (item: QueryHistoryItem) => void;
  saveDraft: (draft: SavedQueryDraft) => void;
  removeDraft: (id: string) => void;
  clearQueryHistory: () => void;
  setCommandPaletteOpen: (open: boolean) => void;
  refreshExplorer: () => Promise<void>;
  refreshActiveTab: () => void;
  refreshTrigger: number;
  isRestored: boolean;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

let queryCounter = 1;

function tabDatabase(tab: StudioTab): string | undefined {
  return tab.database ?? tab.queryState?.database ?? tab.aggregationState?.database ?? tab.indexesState?.database;
}

function getDefaultTabs(initialContext: InitialStudioContext): StudioTab[] {
  const overviewTab: StudioTab = {
    id: "tab-overview",
    title: "Overview",
    type: "overview",
  };

  if (
    initialContext.scopedDatabase &&
    initialContext.collectionsMap[initialContext.scopedDatabase]?.length
  ) {
    const firstCol = initialContext.collectionsMap[initialContext.scopedDatabase][0];
    const colTab: StudioTab = {
      id: `tab-col-${initialContext.scopedDatabase}-${firstCol}`,
      title: firstCol,
      type: "collection",
      database: initialContext.scopedDatabase,
      collection: firstCol,
      collectionState: {
        subTab: "documents",
        viewMode: "table",
        filter: "{}",
        projection: "",
        sort: "",
        limit: 25,
        skip: 0,
        page: 1,
        pageSize: 25,
        totalDocuments: 0,
        documents: [],
        indexes: [],
      },
    };
    return [overviewTab, colTab];
  }

  return [overviewTab];
}

export function WorkspaceProvider({
  initialContext,
  children,
}: {
  initialContext: InitialStudioContext;
  children: ReactNode;
}) {
  const isRestoredRef = useRef(false);
  const [isRestored, setIsRestored] = useState(false);

  const isLocalMode = Boolean(
    initialContext.isLocalMode ??
      (typeof process !== "undefined" &&
        (process.env.NEXT_PUBLIC_LOCAL === "true" || process.env.NEXT_PUBLIC_LOCAL === "1")),
  );
  const storageScope: WorkspaceStorageScope = createWorkspaceStorageScope({
    principalId: initialContext.principal.user_id,
    username: initialContext.principal.username,
    host: initialContext.host,
    port: initialContext.port,
    protocol: initialContext.protocol,
    tls: initialContext.tls,
  });

  // Deterministic initial state to match SSR exactly and eliminate hydration mismatches
  const [tabs, setTabs] = useState<StudioTab[]>(() => getDefaultTabs(initialContext));
  const [activeTabId, setActiveTabId] = useState<string>("tab-overview");
  const [closedTabsHistory, setClosedTabsHistory] = useState<StudioTab[]>([]);
  const [activeActivity, setActiveActivity] = useState<ActivitySection>("explorer");
  const [sidebarWidth, setSidebarWidthState] = useState<number>(280);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState<boolean>(false);
  const [expandedDatabases, setExpandedDatabases] = useState<Record<string, boolean>>({});
  const [searchExplorerQuery, setSearchExplorerQuery] = useState<string>("");
  const [statusMessage, setStatusMessageState] = useState<{
    text: string;
    tone: "info" | "success" | "error";
  } | null>(null);

  const setStatusMessage = useCallback(
    (msg: { text: string; tone: "info" | "success" | "error" } | null) => {
      setStatusMessageState(msg);
      if (
        msg &&
        msg.tone === "error" &&
        (msg.text.toLowerCase().includes("authentication failure") ||
          msg.text.toLowerCase().includes("rejected by the server") ||
          msg.text.toLowerCase().includes("session expired") ||
          msg.text.toLowerCase().includes("no active studio session"))
      ) {
        clearWorkspaceState(storageScope);
        window.location.replace("/api/auth/logout");
      }
    },
    [storageScope],
  );
  const [lastExecutionDurationMs, setLastExecutionDurationMs] = useState<number | null>(null);
  const [history, setHistory] = useState<QueryHistoryItem[]>([]);
  const [savedDrafts, setSavedDrafts] = useState<SavedQueryDraft[]>([]);
  const [isCommandPaletteOpen, setCommandPaletteOpen] = useState<boolean>(false);
  const [databases, setDatabases] = useState<string[]>(initialContext.databases);
  const [collectionsMap, setCollectionsMap] = useState<Record<string, string[]>>(
    initialContext.collectionsMap,
  );
  const [collectionsLoading, setCollectionsLoading] = useState<Record<string, boolean>>({});
  const [isExplorerLoading, setIsExplorerLoading] = useState(false);
  const [databaseScope, setDatabaseScope] = useState<InitialStudioContext["databaseScope"]>(
    initialContext.databaseScope,
  );
  const [isFreeSharedHosting, setIsFreeSharedHosting] = useState(
    initialContext.isFreeSharedHosting,
  );
  const [databaseCapabilityVerified, setDatabaseCapabilityVerified] = useState(
    initialContext.databaseCapabilityVerified,
  );
  const [databaseDiscoveryVerified, setDatabaseDiscoveryVerified] = useState(
    initialContext.databaseDiscoveryVerified,
  );
  const [clusterAdministrationVerified, setClusterAdministrationVerified] = useState(
    initialContext.clusterAdministrationVerified,
  );
  const [databaseManagementAllowed, setDatabaseManagementAllowed] = useState(
    initialContext.databaseManagementAllowed,
  );
  const [databaseCreateAllowed, setDatabaseCreateAllowed] = useState(
    initialContext.databaseCreateAllowed,
  );
  const [databaseDropAllowed, setDatabaseDropAllowed] = useState(
    initialContext.databaseDropAllowed,
  );
  const [capabilities, setCapabilities] = useState(initialContext.capabilities);
  const canUseClusterAdministration =
    databaseScope === "cluster" && databaseDiscoveryVerified && clusterAdministrationVerified;
  const canUseDatabaseAdministration =
    canUseClusterAdministration ||
    capabilities.userList ||
    capabilities.userManagement ||
    capabilities.settingsRead ||
    capabilities.settingsWrite;
  const [refreshTrigger, setRefreshTrigger] = useState<number>(0);
  const dataClientRef = useRef<StudioDataClient | null>(null);
  if (!dataClientRef.current) {
    dataClientRef.current = new StudioDataClient({
      principalId: initialContext.principal.user_id,
      host: initialContext.host,
      port: initialContext.port,
      database: initialContext.scopedDatabase,
    });
  }
  const dataClient = dataClientRef.current!;

  // Restore client-side persisted state from localStorage after mount
  useEffect(() => {
    let ignore = false;
    void Promise.resolve().then(() => {
      if (ignore) return;
      const saved = loadSavedTabs(storageScope);
      const meta = loadWorkspaceMetadata(storageScope);
      const authorizedDatabases = new Set(initialContext.databases);
      const allowedSavedTabs = saved.filter((tab) => {
        if (tab.type === "cluster" && !canUseClusterAdministration) return false;
        if (tab.type === "admin" && !canUseDatabaseAdministration) {
          return false;
        }
        const database = tabDatabase(tab);
        return !database || authorizedDatabases.has(database);
      });

      if (hasSavedTabs(storageScope)) {
        setTabs(allowedSavedTabs);
        if (allowedSavedTabs.length === 0) {
          setActiveTabId("");
        } else if (meta.activeTabId && allowedSavedTabs.some((t) => t.id === meta.activeTabId)) {
          setActiveTabId(meta.activeTabId);
        } else {
          setActiveTabId(allowedSavedTabs[0].id);
        }
      }

      if (meta.activeActivity && (meta.activeActivity as string) !== "settings") {
        if (
          !canUseDatabaseAdministration &&
          (meta.activeActivity === "admin" || meta.activeActivity === "cluster")
        ) {
          setActiveActivity("explorer");
        } else if (meta.activeActivity === "backups" && !isLocalMode) {
          setActiveActivity("explorer");
        } else {
          setActiveActivity(meta.activeActivity);
        }
      }
      if (typeof meta.sidebarWidth === "number") {
        setSidebarWidthState(meta.sidebarWidth);
      }
      if (typeof meta.isSidebarCollapsed === "boolean") {
        setIsSidebarCollapsed(meta.isSidebarCollapsed);
      }
      if (meta.expandedDatabases && Array.isArray(meta.expandedDatabases)) {
        const map: Record<string, boolean> = {};
        for (const db of meta.expandedDatabases) {
          if (authorizedDatabases.has(db)) map[db] = true;
        }
        setExpandedDatabases(map);
      }

      setHistory(loadQueryHistory(storageScope).filter((item) => authorizedDatabases.has(item.database)));
      // Drafts are scoped to this authenticated connection, not to the
      // currently selected database. This keeps them available when database
      // discovery is unavailable or the user reconnects with another target.
      // The server still authorizes the database when a draft is opened/run.
      setSavedDrafts(loadSavedQueryDrafts(storageScope));

      isRestoredRef.current = true;
      setIsRestored(true);
    });

    return () => {
      ignore = true;
    };
  }, [canUseClusterAdministration, canUseDatabaseAdministration, initialContext.databases, isLocalMode, storageScope]);

  // Save tabs on change (only after client restoration to avoid wiping localStorage with initial default)
  useEffect(() => {
    if (!isRestoredRef.current) return;
    saveTabsToStorage(tabs, storageScope);
  }, [storageScope, tabs]);

  // Save workspace metadata on change (only after client restoration)
  useEffect(() => {
    if (!isRestoredRef.current) return;
    saveWorkspaceMetadata({
      activeActivity,
      sidebarWidth,
      isSidebarCollapsed,
      activeTabId,
      expandedDatabases: Object.keys(expandedDatabases).filter((k) => expandedDatabases[k]),
    }, storageScope);
  }, [activeActivity, isSidebarCollapsed, activeTabId, expandedDatabases, sidebarWidth, storageScope]);

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];

  const updateTabState = useCallback((id: string, partial: Partial<StudioTab>) => {
    setTabs((prev) =>
      prev.map((tab) => {
        if (tab.id !== id) return tab;
        return {
          ...tab,
          ...partial,
          collectionState: partial.collectionState
            ? { ...tab.collectionState, ...partial.collectionState } as StudioTab["collectionState"]
            : tab.collectionState,
          queryState: partial.queryState
            ? { ...tab.queryState, ...partial.queryState } as StudioTab["queryState"]
            : tab.queryState,
          aggregationState: partial.aggregationState
            ? { ...tab.aggregationState, ...partial.aggregationState } as StudioTab["aggregationState"]
            : tab.aggregationState,
          indexesState: partial.indexesState
            ? { ...tab.indexesState, ...partial.indexesState } as StudioTab["indexesState"]
            : tab.indexesState,
          adminState: partial.adminState
            ? { ...tab.adminState, ...partial.adminState } as StudioTab["adminState"]
            : tab.adminState,
        };
      }),
    );
  }, []);

  const openCollectionTab = useCallback(
    (database: string, collection: string) => {
      const tabId = `col-${database}-${collection}`;
      const existing = tabs.find((t) => t.id === tabId);
      if (existing) {
        setActiveTabId(tabId);
        return;
      }

      const newTab: StudioTab = {
        id: tabId,
        title: collection,
        type: "collection",
        database,
        collection,
        collectionState: {
          subTab: "documents",
          viewMode: "table",
          filter: "{}",
          projection: "",
          sort: "",
          limit: 25,
          skip: 0,
          page: 1,
          pageSize: 25,
          totalDocuments: 0,
          documents: [],
          indexes: [],
        },
      };

      setTabs((prev) => [...prev, newTab]);
      setActiveTabId(tabId);
    },
    [tabs],
  );

  const openQueryTab = useCallback(
    (database?: string, collection?: string, initialFilter = "{}") => {
      const targetDb = database || databases[0];
      if (!targetDb) {
        setStatusMessage({
          text: "Select an authorized database before opening a query tab.",
          tone: "error",
        });
        return;
      }
      const targetCol = collection || collectionsMap[targetDb]?.[0] || "collection";
      const tabId = `query-${Date.now()}-${queryCounter++}`;
      const title = `Query ${queryCounter}`;

      const newTab: StudioTab = {
        id: tabId,
        title,
        type: "query",
        database: targetDb,
        collection: targetCol,
        queryState: {
          queryName: title,
          database: targetDb,
          collection: targetCol,
          queryMode: "find",
          filter: initialFilter,
          projection: "",
          sort: "",
          limit: 50,
          skip: 0,
          rawJson: JSON.stringify({ filter: {}, limit: 50 }, null, 2),
          results: null,
          resultCount: 0,
          viewMode: "table",
        },
      };

      setTabs((prev) => [...prev, newTab]);
      setActiveTabId(tabId);
    },
    [databases, collectionsMap, setStatusMessage],
  );

  const openAggregationTab = useCallback(
    (database?: string, collection?: string) => {
      const targetDb = database || databases[0];
      if (!targetDb) {
        setStatusMessage({
          text: "Select an authorized database before opening an aggregation tab.",
          tone: "error",
        });
        return;
      }
      const targetCol = collection || collectionsMap[targetDb]?.[0] || "collection";
      const tabId = `agg-${Date.now()}-${queryCounter++}`;
      const title = `Pipeline ${queryCounter}`;

      const newTab: StudioTab = {
        id: tabId,
        title,
        type: "aggregation",
        database: targetDb,
        collection: targetCol,
        aggregationState: {
          name: title,
          database: targetDb,
          collection: targetCol,
          mode: "visual",
          stages: [
            {
              id: "stage-1",
              stageOperator: "$match",
              stageJson: '{\n  "active": true\n}',
              enabled: true,
            },
          ],
          rawPipelineJson: '[\n  {\n    "$match": {\n      "active": true\n    }\n  }\n]',
          results: null,
          resultCount: 0,
          viewMode: "table",
        },
      };

      setTabs((prev) => [...prev, newTab]);
      setActiveTabId(tabId);
    },
    [databases, collectionsMap, setStatusMessage],
  );

  const openIndexesTab = useCallback(
    (database: string, collection: string) => {
      const tabId = `indexes-${database}-${collection}`;
      const existing = tabs.find((t) => t.id === tabId);
      if (existing) {
        setActiveTabId(tabId);
        return;
      }

      const newTab: StudioTab = {
        id: tabId,
        title: `Indexes: ${collection}`,
        type: "indexes",
        database,
        collection,
        indexesState: {
          database,
          collection,
          indexes: [],
        },
      };

      setTabs((prev) => [...prev, newTab]);
      setActiveTabId(tabId);
    },
    [tabs],
  );

  const openOverviewTab = useCallback(() => {
    const tabId = "tab-overview";
    const existing = tabs.find((t) => t.id === tabId);
    if (!existing) {
      setTabs((prev) => [
        {
          id: tabId,
          title: "Overview",
          type: "overview",
        },
        ...prev,
      ]);
    }
    setActiveTabId(tabId);
  }, [tabs]);

  const openClusterTab = useCallback(() => {
    if (!canUseClusterAdministration) {
      setStatusMessage({
        text: "Cluster administration is unavailable until cluster-level access is verified.",
        tone: "error",
      });
      return;
    }
    const tabId = "tab-cluster";
    const existing = tabs.find((t) => t.id === tabId);
    if (!existing) {
      setTabs((prev) => [
        ...prev,
        {
          id: tabId,
          title: "Cluster Topology",
          type: "cluster",
        },
      ]);
    }
    setActiveTabId(tabId);
  }, [canUseClusterAdministration, setStatusMessage, tabs]);

  const openAdminTab = useCallback(
    (
      subSection: "users" | "roles" | "backups" | "settings",
      settingsPane?: "general" | "cors" | "performance" | "limits" | "backups",
    ) => {
      if (!canUseDatabaseAdministration) {
        setStatusMessage({
          text: "Governance administration is unavailable for this authenticated principal.",
          tone: "error",
        });
        return;
      }
      const tabId = `admin-${subSection}`;
      const titles: Record<string, string> = {
        users: "User Governance",
        roles: "Roles & Permissions",
        backups: "Backup Repository",
        settings: "Studio Settings",
      };

      const existing = tabs.find((t) => t.id === tabId);
      if (existing) {
        if (settingsPane && existing.adminState) {
          updateTabState(tabId, {
            adminState: { ...existing.adminState, settingsPane },
          });
        }
        setActiveTabId(tabId);
        return;
      }

      const newTab: StudioTab = {
        id: tabId,
        title: titles[subSection] || "Administration",
        type: "admin",
        adminState: {
          subSection,
          settingsPane: settingsPane || "general",
        },
      };

      setTabs((prev) => [...prev, newTab]);
      setActiveTabId(tabId);
    },
    [canUseDatabaseAdministration, setStatusMessage, tabs, updateTabState],
  );

  const closeTab = useCallback(
    (id: string) => {
      setTabs((prev) => {
        const index = prev.findIndex((t) => t.id === id);
        if (index === -1) return prev;
        const target = prev[index];
        setClosedTabsHistory((h) => [target, ...h].slice(0, 10));

        const nextTabs = prev.filter((t) => t.id !== id);
        if (activeTabId === id) {
          if (nextTabs.length > 0) {
            const nextIndex = Math.min(index, nextTabs.length - 1);
            setActiveTabId(nextTabs[nextIndex].id);
          } else {
            // Keep at least one overview tab
            const defaultOverview: StudioTab = {
              id: "tab-overview",
              title: "Overview",
              type: "overview",
            };
            setActiveTabId(defaultOverview.id);
            return [defaultOverview];
          }
        }
        return nextTabs;
      });
    },
    [activeTabId],
  );

  const closeOtherTabs = useCallback(
    (id: string) => {
      setTabs((prev) => {
        const keep = prev.filter((t) => t.id === id);
        setActiveTabId(id);
        return keep.length ? keep : prev;
      });
    },
    [],
  );

  const closeTabsToRight = useCallback(
    (id: string) => {
      setTabs((prev) => {
        const index = prev.findIndex((t) => t.id === id);
        if (index === -1) return prev;
        const keep = prev.slice(0, index + 1);
        if (!keep.some((t) => t.id === activeTabId)) {
          setActiveTabId(id);
        }
        return keep;
      });
    },
    [activeTabId],
  );

  const closeAllTabs = useCallback(() => {
    setTabs([]);
    setActiveTabId("");
  }, []);

  const reopenClosedTab = useCallback(() => {
    if (closedTabsHistory.length === 0) return;
    const [mostRecent, ...rest] = closedTabsHistory;
    setClosedTabsHistory(rest);
    setTabs((prev) => [...prev, mostRecent]);
    setActiveTabId(mostRecent.id);
  }, [closedTabsHistory]);

  const reorderTabs = useCallback((startIndex: number, endIndex: number) => {
    setTabs((prev) => {
      const result = Array.from(prev);
      const [removed] = result.splice(startIndex, 1);
      result.splice(endIndex, 0, removed);
      return result;
    });
  }, []);

  const toggleSidebar = useCallback(() => {
    setIsSidebarCollapsed((prev) => !prev);
  }, []);

  const setSidebarWidth = useCallback((width: number) => {
    const clamped = Math.max(180, Math.min(500, width));
    setSidebarWidthState(clamped);
  }, []);

  const toggleDatabaseExpanded = useCallback((db: string) => {
    setExpandedDatabases((prev) => ({
      ...prev,
      [db]: !prev[db],
    }));
  }, []);

  const loadDatabases = useCallback(async (force = false) => {
    setIsExplorerLoading(true);
    try {
      const res = await dataClient.listDatabases(force);
      if (res.ok && res.data) {
        const authorizedDatabases = new Set(res.data.databases);
        setDatabases((previous) => {
          const changed = previous.length !== res.data!.databases.length ||
            previous.some((database, index) => database !== res.data!.databases[index]);
          if (changed) dataClient.clearCache();
          return res.data!.databases;
        });
        setCollectionsMap((previous) =>
          Object.fromEntries(
            Object.entries(previous).filter(([database]) => authorizedDatabases.has(database)),
          ),
        );
        setExpandedDatabases((previous) =>
          Object.fromEntries(
            Object.entries(previous).filter(([database]) => authorizedDatabases.has(database)),
          ),
        );
        setTabs((previous) => {
          const filtered = previous.filter((tab) => {
            const refreshedCanUseClusterAdministration =
              res.data!.databaseScope === "cluster" &&
              res.data!.databaseDiscoveryVerified &&
              res.data!.clusterAdministrationVerified;
            if (
              !refreshedCanUseClusterAdministration &&
              (tab.type === "cluster" ||
                (tab.type === "admin" && !(refreshedCanUseClusterAdministration ||
                  res.data!.capabilities.userList ||
                  res.data!.capabilities.userManagement ||
                  res.data!.capabilities.settingsRead ||
                  res.data!.capabilities.settingsWrite)))
            ) {
              return false;
            }
            const database = tabDatabase(tab);
            return !database || authorizedDatabases.has(database);
          });
          const nextTabs = filtered.length > 0
            ? filtered
            : [{ id: "tab-overview", title: "Overview", type: "overview" as const }];
          setActiveTabId((current) => nextTabs.some((tab) => tab.id === current) ? current : "tab-overview");
          return nextTabs;
        });
        if (
          !(res.data.databaseScope === "cluster" &&
            res.data.databaseDiscoveryVerified &&
            res.data.clusterAdministrationVerified)
        ) {
          setActiveActivity((current) =>
            current === "admin" || current === "cluster" ? "explorer" : current,
          );
        }
        setDatabaseScope(res.data.databaseScope);
        setIsFreeSharedHosting(res.data.isFreeSharedHosting);
        setDatabaseCapabilityVerified(res.data.databaseCapabilityVerified);
        setDatabaseDiscoveryVerified(res.data.databaseDiscoveryVerified);
        setClusterAdministrationVerified(res.data.clusterAdministrationVerified);
        setDatabaseManagementAllowed(res.data.databaseManagementAllowed);
        setDatabaseCreateAllowed(res.data.databaseCreateAllowed);
        setDatabaseDropAllowed(res.data.databaseDropAllowed);
        setCapabilities(res.data.capabilities);
      } else if (!res.ok) {
        setStatusMessage({ text: res.error || "Failed to load databases", tone: "error" });
      }
    } catch (error) {
      setStatusMessage({ text: error instanceof Error ? error.message : "Failed to load databases", tone: "error" });
    } finally {
      setIsExplorerLoading(false);
    }
  }, [dataClient, setStatusMessage]);

  const loadDatabaseCollections = useCallback(async (db: string, force = false) => {
    const database = db.trim();
    if (!database) return false;
    if (isFreeSharedHosting && !databases.includes(database)) {
      setStatusMessage({ text: "Database is not available for this connection.", tone: "error" });
      return false;
    }
    if (!force && Object.prototype.hasOwnProperty.call(collectionsMap, database)) return true;
    setCollectionsLoading((prev) => ({ ...prev, [database]: true }));
    try {
      const res = await dataClient.listCollections(database, force);
      if (res.ok && res.data) {
        setDatabases((prev) => (prev.includes(database) ? prev : [...prev, database]));
        setCollectionsMap((prev) => ({ ...prev, [database]: res.data?.collections ?? [] }));
        setDatabaseScope(res.data.databaseScope);
        setCapabilities(res.data.capabilities);
        setDatabaseCapabilityVerified(res.data.capabilities.permissionsVerified);
        setDatabaseManagementAllowed(
          res.data.capabilities.databaseCreate && res.data.capabilities.databaseDrop,
        );
        setDatabaseCreateAllowed(res.data.capabilities.databaseCreate);
        setDatabaseDropAllowed(res.data.capabilities.databaseDrop);
        return true;
      } else if (!res.ok) {
        setStatusMessage({ text: res.error || `Failed to load collections for ${database}`, tone: "error" });
      }
    } catch (error) {
      setStatusMessage({ text: error instanceof Error ? error.message : `Failed to load collections for ${database}`, tone: "error" });
    } finally {
      setCollectionsLoading((prev) => ({ ...prev, [database]: false }));
    }
    return false;
  }, [collectionsMap, dataClient, databases, isFreeSharedHosting, setStatusMessage]);

  useEffect(() => {
    // Local development keeps the previous convenience behavior. Hosted
    // connections must explicitly request discovery or provide a database.
    if (isRestored && isLocalMode && activeActivity === "explorer" && databases.length === 0) {
      void loadDatabases();
    }
  }, [activeActivity, databases.length, isLocalMode, isRestored, loadDatabases]);

  const addQueryHistory = useCallback((item: QueryHistoryItem) => {
    setHistory((prev) => [item, ...prev.filter((i) => i.id !== item.id)].slice(0, 50));
    saveQueryHistoryItem(item, storageScope);
  }, [storageScope]);

  const saveDraft = useCallback((draft: SavedQueryDraft) => {
    setSavedDrafts((prev) => [draft, ...prev.filter((d) => d.id !== draft.id)].slice(0, 30));
    saveQueryDraftToStorage(draft, storageScope);
  }, [storageScope]);

  const removeDraft = useCallback((id: string) => {
    setSavedDrafts((prev) => prev.filter((d) => d.id !== id));
    removeQueryDraftFromStorage(id, storageScope);
  }, [storageScope]);

  const clearHistory = useCallback(() => {
    clearQueryHistory(storageScope);
    setHistory([]);
  }, [storageScope]);

  const refreshExplorer = useCallback(async () => {
    await loadDatabases(true);
    const expanded = Object.keys(expandedDatabases).filter((db) => expandedDatabases[db]);
    await Promise.all(expanded.map((db) => loadDatabaseCollections(db, true)));
  }, [expandedDatabases, loadDatabaseCollections, loadDatabases]);

  const refreshActiveTab = useCallback(() => {
    setRefreshTrigger((prev) => prev + 1);
  }, []);

  // Global Keyboard Shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const isMac = navigator.platform.toUpperCase().includes("MAC");
      const modifier = isMac ? e.metaKey : e.ctrlKey;

      // Ctrl + Shift + P: Command Palette
      if (modifier && e.shiftKey && (e.key === "P" || e.key === "p")) {
        e.preventDefault();
        setCommandPaletteOpen((prev) => !prev);
        return;
      }

      // Ctrl + P: Quick Open / Command Palette
      if (modifier && !e.shiftKey && (e.key === "P" || e.key === "p")) {
        e.preventDefault();
        setCommandPaletteOpen(true);
        return;
      }

      // Ctrl + B: Toggle Explorer Sidebar
      if (modifier && (e.key === "B" || e.key === "b")) {
        e.preventDefault();
        toggleSidebar();
        return;
      }

      // Ctrl + W: Close Active Tab
      if (modifier && (e.key === "W" || e.key === "w")) {
        e.preventDefault();
        if (activeTabId) {
          closeTab(activeTabId);
        }
        return;
      }

      // Ctrl + Tab / Ctrl + Shift + Tab: Switch tabs
      if (modifier && e.key === "Tab") {
        e.preventDefault();
        const currentIndex = tabs.findIndex((t) => t.id === activeTabId);
        if (currentIndex !== -1 && tabs.length > 1) {
          const delta = e.shiftKey ? -1 : 1;
          const nextIndex = (currentIndex + delta + tabs.length) % tabs.length;
          setActiveTabId(tabs[nextIndex].id);
        }
        return;
      }

      // Ctrl + R: Refresh current view (safely intercepted without browser page reload)
      if (modifier && (e.key === "R" || e.key === "r")) {
        e.preventDefault();
        refreshActiveTab();
        return;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeTabId, tabs, closeTab, toggleSidebar, refreshActiveTab]);

  return (
    <WorkspaceContext.Provider
      value={{
        initialContext,
        isLocalMode,
        tabs,
        activeTab,
        activeTabId,
        activeActivity,
        sidebarWidth,
        isSidebarCollapsed,
        expandedDatabases,
        searchExplorerQuery,
        statusMessage,
        lastExecutionDurationMs,
        history,
        savedDrafts,
        isCommandPaletteOpen,
        databases,
        collectionsMap,
        collectionsLoading,
        isExplorerLoading,
        databaseScope,
        isFreeSharedHosting,
        databaseCapabilityVerified,
        databaseDiscoveryVerified,
        clusterAdministrationVerified,
        databaseManagementAllowed,
        databaseCreateAllowed,
        databaseDropAllowed,
        capabilities,
        canUseClusterAdministration,
        canUseDatabaseAdministration,
        dataClient,
        openCollectionTab,
        openQueryTab,
        openAggregationTab,
        openIndexesTab,
        openOverviewTab,
        openClusterTab,
        openAdminTab,
        closeTab,
        closeOtherTabs,
        closeTabsToRight,
        closeAllTabs,
        reopenClosedTab,
        setActiveTab: setActiveTabId,
        updateTabState,
        reorderTabs,
        toggleSidebar,
        setSidebarWidth,
        setActiveActivity,
        toggleDatabaseExpanded,
        loadDatabases,
        loadDatabaseCollections,
        setSearchExplorerQuery,
        setStatusMessage,
        setLastExecutionDurationMs,
        addQueryHistory,
        saveDraft,
        removeDraft,
        clearQueryHistory: clearHistory,
        setCommandPaletteOpen,
        refreshExplorer,
        refreshActiveTab,
        refreshTrigger,
        isRestored,
      }}
    >
      {children}
    </WorkspaceContext.Provider>
  );
}

export function useWorkspace(): WorkspaceContextValue {
  const context = useContext(WorkspaceContext);
  if (!context) {
    throw new Error("useWorkspace must be used within a WorkspaceProvider");
  }
  return context;
}
