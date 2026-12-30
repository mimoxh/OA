"use client";

/**
 * BaseWorkspace 的数据层：
 * - client 模式（云文档）：全部行在内存中，本地筛选 / 排序 / 搜索，行为与今天一致。
 * - server 模式（Base）：视图配置序列化成查询，250ms 防抖后分页拉取；变更在本地补丁，不整页重取。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { PersonOption, ViewFilterEntry } from "@/lib/docs/database/types";
import {
  BASE_PAGE_SIZE,
  type FieldDefinition,
  type GroupPage,
  type RowDTO,
  type RowPatch,
  type RowWriteDTO,
  type ViewDefinition,
} from "@/lib/base/core/types";
import { evaluateRows, isCalendarField } from "./lib/engine-bridge";
import { serializeViewQuery } from "./lib/field-rules";
import { insertRowAfter as insertRowAfterRows } from "./lib/row-ops";
import { RowWriteQueue } from "./lib/row-writes";
import type { SchemaSaveResult, WorkspaceClient, WorkspacePayload } from "./lib/table-client";

export interface TableData {
  payload: WorkspacePayload | null;
  loading: boolean;
  loadError: string | null;
  search: string;
  setSearch: (s: string) => void;
  /** 传给当前视图渲染的行 */
  visibleRows: RowDTO[];
  /** client 模式为全量行；server 模式为已加载的行 */
  allRows: RowDTO[];
  total: number;
  nextCursor: string | null;
  loadingMore: boolean;
  /** server 模式：当前条件的结果还没回来，显示的行属于上一次查询 */
  querying: boolean;
  /** server 模式看板的分组分页 */
  serverGroups: GroupPage[] | undefined;
  membersById: ReadonlyMap<string, PersonOption>;
  reload: () => Promise<void>;
  loadMore: () => void;
  loadMoreGroup: (key: string | null) => void;
  setCalendarRange: (startDay: string, endDay: string) => void;
  applyCreatedRow: (row: RowDTO) => void;
  applyUpdatedRow: (row: RowDTO) => void;
  /** 写一行并显示结果；多值字段先显示后确认，失败时退回并抛出 */
  writeRow: (rowId: string, patch: RowPatch) => Promise<RowWriteDTO>;
  applyRemovedRows: (rowIds: readonly string[]) => void;
  applyReorderedRows: (orderedRowIds: readonly string[]) => void;
  insertRowAfter: (row: RowDTO, afterRowId: string) => string[] | null;
  isLoaded: (rowId: string) => boolean;
  rowChanged: (rowId: string) => Promise<void>;
  saveFields: (fields: FieldDefinition[], views?: ViewDefinition[]) => Promise<FieldDefinition[] | null>;
  setPayload: (fn: (prev: WorkspacePayload) => WorkspacePayload) => void;
}

const NO_FILTERS: readonly ViewFilterEntry[] = [];

export function useTableData({
  client,
  initialPayload,
  view,
  userId,
  rowFilters = NO_FILTERS,
  onRowChange,
  search: hostSearch,
}: {
  client: WorkspaceClient;
  initialPayload?: WorkspacePayload;
  /** 当前生效视图（草稿合并后）；null 表示还没加载 */
  view: ViewDefinition | null;
  userId: string | null;
  /** 宿主限定的行范围，与视图自带的筛选同时生效 */
  rowFilters?: readonly ViewFilterEntry[];
  /** 一行有变化后回调；返回 false 表示这一行不该留在列表里 */
  onRowChange?: (before: RowDTO | undefined, after: RowDTO | undefined) => boolean | void;
  /** 宿主给出的关键词；不给时由 setSearch 控制 */
  search?: string;
}): TableData {
  const server = client.mode === "server";
  const [payload, setPayloadState] = useState<WorkspacePayload | null>(initialPayload ?? null);
  const [loading, setLoading] = useState(!initialPayload);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [ownSearch, setSearch] = useState("");
  const search = hostSearch ?? ownSearch;

  // server 模式的分页状态；首屏直接用 payload.page
  const [pageRows, setPageRows] = useState<RowDTO[]>(() => initialPayload?.page?.rows ?? []);
  const [pageTotal, setPageTotal] = useState(() => initialPayload?.page?.total ?? initialPayload?.page?.rows.length ?? 0);
  const [nextCursor, setNextCursor] = useState<string | null>(() => initialPayload?.page?.nextCursor ?? null);
  const [serverGroups, setServerGroups] = useState<GroupPage[] | undefined>(() => initialPayload?.page?.groups);
  const [loadingMore, setLoadingMore] = useState(false);
  const [shownQuery, setShownQuery] = useState("");
  const [calendarRange, setCalendarRangeState] = useState<{ start: string; end: string } | null>(null);

  const fields = useMemo(() => payload?.table.fields ?? [], [payload?.table.fields]);
  const membersById = useMemo(
    () => new Map((payload?.members ?? []).map((m) => [m.id, m])),
    [payload?.members],
  );

  const setPayload = useCallback((fn: (prev: WorkspacePayload) => WorkspacePayload) => {
    setPayloadState((prev) => (prev ? fn(prev) : prev));
  }, []);

  const requestSeq = useRef(0);
  const lastQueryJson = useRef("");
  // server 模式重载：表结构接口不带行，清掉「上次查询」后重新跑一遍当前视图的查询（旧行保留到新结果返回）
  const [reloadTick, setReloadTick] = useState(0);

  const reload = useCallback(async () => {
    try {
      const next = await client.load();
      setPayloadState(next);
      setLoadError(null);
      if (client.mode === "server") {
        if (next.page) {
          setPageRows(next.page.rows);
          setPageTotal(next.page.total ?? next.page.rows.length);
          setNextCursor(next.page.nextCursor ?? null);
          setServerGroups(next.page.groups);
        } else {
          lastQueryJson.current = "";
          setReloadTick((t) => t + 1);
        }
      }
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, [client]);

  // 首次加载（无 initialPayload 时）
  useEffect(() => {
    if (initialPayload) return;
    let cancelled = false;
    client
      .load()
      .then((next) => {
        if (cancelled) return;
        setPayloadState(next);
        setLoadError(null);
        if (client.mode === "server") {
          setPageRows(next.page?.rows ?? []);
          setPageTotal(next.page?.total ?? next.page?.rows.length ?? 0);
          setNextCursor(next.page?.nextCursor ?? null);
          setServerGroups(next.page?.groups);
        }
      })
      .catch((e) => {
        if (!cancelled) setLoadError(e instanceof Error ? e.message : "加载失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, initialPayload]);

  // ── server 模式：视图配置 → 查询 ──
  const calendarDateField = useMemo(() => {
    if (!view || view.type !== "calendar") return null;
    return fields.find((f) => f.id === view.datePropertyId && isCalendarField(f)) ?? fields.find((f) => isCalendarField(f)) ?? null;
  }, [view, fields]);

  const queryJson = useMemo(() => {
    if (!server || !view) return "";
    const extraFilters: ViewFilterEntry[] = [...rowFilters];
    if (view.type === "calendar" && calendarRange && calendarDateField) {
      extraFilters.push(
        { propertyId: calendarDateField.id, operator: "gte", value: calendarRange.start },
        { propertyId: calendarDateField.id, operator: "lte", value: calendarRange.end },
      );
    }
    const groupPropertyId = view.type === "board" ? view.groupPropertyId : undefined;
    const q = serializeViewQuery(view, {
      fields,
      userId,
      search,
      extraFilters,
      groupPropertyId,
      limit: view.type === "calendar" ? BASE_PAGE_SIZE.max : BASE_PAGE_SIZE.default,
    });
    return JSON.stringify(q);
  }, [server, view, fields, userId, search, rowFilters, calendarRange, calendarDateField]);

  const fetchPage = useCallback(
    async (qJson: string, cursor: string | null, append: boolean) => {
      const seq = ++requestSeq.current;
      if (append) setLoadingMore(true);
      try {
        const q = JSON.parse(qJson) as Record<string, unknown>;
        if (cursor != null) q.cursor = cursor;
        const page = await client.query(q);
        if (seq !== requestSeq.current) return;
        if (page.groups) {
          // 分组查询（看板第一页或换视图）：整组替换
          setServerGroups(page.groups);
          setPageRows(page.groups.flatMap((g) => g.rows));
          setPageTotal(page.total);
          setNextCursor(null);
        } else if (append) {
          setPageRows((prev) => {
            const seen = new Set(prev.map((r) => r.id));
            return [...prev, ...page.rows.filter((r) => !seen.has(r.id))];
          });
          setPageTotal(page.total);
          setNextCursor(page.nextCursor);
        } else {
          setPageRows(page.rows);
          setPageTotal(page.total);
          setNextCursor(page.nextCursor);
          setServerGroups(undefined);
        }
      } catch (e) {
        // 查询失败保留旧数据；过期请求不打扰
        if (seq === requestSeq.current) {
          toast.error(e instanceof Error ? e.message : "加载数据失败");
        }
      } finally {
        if (seq === requestSeq.current) {
          if (append) setLoadingMore(false);
          else setShownQuery(qJson);
        }
      }
    },
    [client],
  );

  const rowFiltersKey = JSON.stringify(rowFilters);
  const queriedRowFilters = useRef(rowFiltersKey);
  useEffect(() => {
    if (!server || !queryJson) return;
    if (queryJson === lastQueryJson.current) return;
    // 首次：lastQueryJson 为空时，只有首屏数据已存在且查询是「裸查询」（无筛选 / 排序 / 搜索 / 分组）才直接采用；
    // 预置视图带条件时仍要真正查询一次，否则会展示未过滤的行
    const first = lastQueryJson.current === "";
    lastQueryJson.current = queryJson;
    const q = JSON.parse(queryJson) as Record<string, unknown>;
    const plain = q.filters == null && q.sorts == null && q.search == null && q.groupPropertyId == null;
    if (first && payload?.page && plain) return;
    // 防抖是给搜索框和筛选面板边输入边查用的；宿主换行范围是一次点击，马上查
    const delay = queriedRowFilters.current === rowFiltersKey ? 250 : 0;
    queriedRowFilters.current = rowFiltersKey;
    const timer = setTimeout(() => {
      void fetchPage(queryJson, null, false);
    }, delay);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server, queryJson, reloadTick]);

  const loadMore = useCallback(() => {
    if (!server || !queryJson || nextCursor == null || loadingMore) return;
    void fetchPage(queryJson, nextCursor, true);
  }, [server, queryJson, nextCursor, loadingMore, fetchPage]);

  // 日历视图：最多自动跟随 4 页
  const calendarPagesRef = useRef(1);
  useEffect(() => {
    calendarPagesRef.current = 1;
  }, [queryJson]);
  useEffect(() => {
    if (!server || view?.type !== "calendar") return;
    if (nextCursor != null && !loadingMore && calendarPagesRef.current < 4 && queryJson) {
      calendarPagesRef.current += 1;
      void fetchPage(queryJson, nextCursor, true);
    }
  }, [server, view?.type, nextCursor, loadingMore, queryJson, fetchPage]);

  const loadMoreGroup = useCallback(
    (key: string | null) => {
      if (!server || !queryJson || !serverGroups) return;
      const group = serverGroups.find((g) => g.key === key);
      if (!group || group.nextCursor == null) return;
      const q = JSON.parse(queryJson) as Record<string, unknown>;
      q.groupKey = key;
      q.cursor = group.nextCursor;
      const seq = ++requestSeq.current;
      void client
        .query(q)
        .then((page) => {
          if (seq !== requestSeq.current) return;
          const incoming = page.rows;
          setServerGroups((prev) =>
            prev?.map((g) => {
              if (g.key !== key) return g;
              const seen = new Set(g.rows.map((r) => r.id));
              return {
                ...g,
                rows: [...g.rows, ...incoming.filter((r) => !seen.has(r.id))],
                total: page.groups?.find((x) => x.key === key)?.total ?? g.total,
                nextCursor: page.nextCursor,
              };
            }),
          );
          setPageRows((prev) => {
            const seen = new Set(prev.map((r) => r.id));
            return [...prev, ...incoming.filter((r) => !seen.has(r.id))];
          });
        })
        .catch((e) => {
          if (seq === requestSeq.current) {
            toast.error(e instanceof Error ? e.message : "加载数据失败");
          }
        });
    },
    [server, queryJson, serverGroups, client],
  );

  const setCalendarRange = useCallback((startDay: string, endDay: string) => {
    setCalendarRangeState((prev) => (prev && prev.start === startDay && prev.end === endDay ? prev : { start: startDay, end: endDay }));
  }, []);

  // ── 本地行补丁 ──
  // 当前显示的行：异步操作完成时据此判断行是否还在、取改动前的内容
  const loadedRows = useRef<ReadonlyMap<string, RowDTO>>(new Map());
  const isLoaded = useCallback((rowId: string) => loadedRows.current.has(rowId), []);

  const patchRows = useCallback(
    (fn: (rows: RowDTO[]) => RowDTO[], totalDelta = 0) => {
      if (server) {
        setPageRows((prev) => fn(prev));
        if (totalDelta) setPageTotal((t) => Math.max(0, t + totalDelta));
      } else {
        setPayloadState((prev) =>
          prev?.page ? { ...prev, page: { ...prev.page, rows: fn(prev.page.rows), total: Math.max(0, prev.page.total + totalDelta) } } : prev,
        );
      }
    },
    [server],
  );

  const applyCreatedRow = useCallback(
    (row: RowDTO) => {
      if (onRowChange?.(undefined, row) !== false) patchRows((rows) => [...rows, row], 1);
    },
    [patchRows, onRowChange],
  );

  const dropRows = useCallback(
    (rowIds: readonly string[]) => {
      // 本人的操作会先后收到接口返回和实时事件，已经移除的不重复扣总数
      const removed = new Set(rowIds.filter(isLoaded));
      patchRows((rows) => rows.filter((r) => !removed.has(r.id)), -removed.size);
    },
    [patchRows, isLoaded],
  );

  const showRow = useCallback(
    (row: RowDTO) => {
      if (onRowChange?.(loadedRows.current.get(row.id), row) === false) dropRows([row.id]);
      else patchRows((rows) => rows.map((r) => (r.id === row.id ? row : r)));
    },
    [patchRows, dropRows, onRowChange],
  );

  const [rowWrites] = useState(() => new RowWriteQueue());
  const applyUpdatedRow = useCallback((row: RowDTO) => showRow(rowWrites.reconcile(row)), [rowWrites, showRow]);

  const writeRow = useCallback(
    (rowId: string, patch: RowPatch): Promise<RowWriteDTO> =>
      rowWrites.write<RowWriteDTO>(rowId, patch, {
        current: loadedRows.current.get(rowId),
        fields,
        write: () => client.updateRow(rowId, patch),
        // 接手结果只交给调用方提示，不留在行上
        show: (row) => {
          const shown: RowWriteDTO = { ...row };
          delete shown.orcaTakeover;
          showRow(shown);
        },
      }),
    [rowWrites, fields, client, showRow],
  );

  const applyRemovedRows = useCallback(
    (rowIds: readonly string[]) => {
      dropRows(rowIds);
      for (const id of rowIds) onRowChange?.(loadedRows.current.get(id), undefined);
    },
    [dropRows, onRowChange],
  );

  const applyReorderedRows = useCallback(
    (orderedRowIds: readonly string[]) => {
      const orderMap = new Map(orderedRowIds.map((id, idx) => [id, idx]));
      patchRows((rows) => rows.map((r) => (orderMap.has(r.id) ? { ...r, sortOrder: orderMap.get(r.id)! } : r)));
    },
    [patchRows],
  );

  const rowChanged = useCallback(
    async (rowId: string) => {
      try {
        const rows = await client.getRows([rowId]);
        if (rows[0]) applyUpdatedRow(rows[0]);
      } catch {
        // 单行刷新失败忽略
      }
    },
    [client, applyUpdatedRow],
  );

  const saveFields = useCallback(
    async (fields: FieldDefinition[], views?: ViewDefinition[]): Promise<FieldDefinition[] | null> => {
      const result: SchemaSaveResult = await client.saveFields(fields, views);
      // 有计算类字段（formula / rollup / lookup）时整表重取，让计算值立即更新
      const hasComputed = result.fields.some(
        (p) => !p.deletedAt && (p.type === "formula" || p.type === "rollup" || p.type === "lookup"),
      );
      if (hasComputed) {
        await reload();
      } else {
        setPayloadState((prev) =>
          prev
            ? {
                ...prev,
                table: { ...prev.table, fields: result.fields, revision: result.revision },
                views: result.views.length ? result.views : prev.views,
              }
            : prev,
        );
      }
      return result.fields;
    },
    [client, reload],
  );

  // ── client 模式：本地求值 ──
  const allRows = useMemo(
    () => (server ? pageRows : (payload?.page?.rows ?? [])),
    [server, pageRows, payload?.page?.rows],
  );
  useEffect(() => {
    loadedRows.current = new Map(allRows.map((r) => [r.id, r]));
  }, [allRows]);

  // 同步计算插入后的完整顺序：返回有序 id 列表供 reorderRows 落库；afterRowId 不存在返回 null
  const insertRowAfter = useCallback(
    (row: RowDTO, afterRowId: string): string[] | null => {
      const result = insertRowAfterRows(allRows, row, afterRowId);
      if (!result) return null;
      patchRows(() => result.rows, 1);
      return result.orderedIds;
    },
    [allRows, patchRows],
  );

  const visibleRows = useMemo(() => {
    if (!view) return server ? pageRows : [];
    if (!server) {
      return evaluateRows(payload?.page?.rows ?? [], fields, { ...view, filters: [...view.filters, ...rowFilters] }, { search, membersById, userId });
    }
    // server 模式：行已经按查询条件返回，直接展示
    return pageRows;
  }, [server, view, rowFilters, payload?.page?.rows, pageRows, fields, search, membersById, userId]);

  const total = server ? pageTotal : visibleRows.length;

  return {
    payload,
    loading,
    loadError,
    search,
    setSearch,
    visibleRows,
    allRows,
    total,
    nextCursor: server ? nextCursor : null,
    loadingMore,
    querying: server && !payload?.page && shownQuery !== queryJson,
    serverGroups: server ? serverGroups : undefined,
    membersById,
    reload,
    loadMore,
    loadMoreGroup,
    setCalendarRange,
    applyCreatedRow,
    applyUpdatedRow,
    writeRow,
    applyRemovedRows,
    applyReorderedRows,
    insertRowAfter,
    isLoaded,
    rowChanged,
    saveFields,
    setPayload,
  };
}
