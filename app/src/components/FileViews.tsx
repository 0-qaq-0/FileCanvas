import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  FolderOpen,
  FolderPlus,
  LayoutGrid,
  List,
  Rows3,
  Eye,
  Search,
  X,
} from 'lucide-react';
import type { CanvasNode, NodeMap } from '../domain/types';
import type { FilterResult } from '../domain/filter';
import type { GroupBy, SortDir, SortKey, ViewMode } from '../domain/preferences';
import { GROUP_BYS, ICON_SCALE_STEP, SORT_KEYS } from '../domain/preferences';
import { formatModified, groupNodes, listRows, pendingLabel, sortNodes } from '../domain/listing';
import { children, isDescendant, topLevelSelection } from '../domain/workspace';
import { CardVisual } from './ExpandedCanvas';
import { FileIcon, formatSize } from './FileIcon';
import { FileFacts, FolderVisual } from './FileFacts';
import { fileInfo, summarizeFolders, folderDescription, folderSize } from '../domain/file-info';
import type { FolderSummary } from '../domain/file-info';
import type { MenuItem } from './ContextMenu';

const SORT_LABEL: Record<SortKey, string> = {
  name: '名称',
  type: '类型',
  size: '大小',
  modified: '修改时间',
};
const GROUP_LABEL: Record<GroupBy, string> = {
  type: '文件类型',
  month: '修改月份',
  status: '计划状态',
};
const VIEW_LABEL: Record<Exclude<ViewMode, 'canvas'>, string> = {
  tiles: '平铺',
  groups: '分组',
  list: '列表',
};
export const VIEW_ICON = { tiles: LayoutGrid, groups: Rows3, list: List } as const;

const NODES = 'application/x-filecanvas-nodes';
const SOURCE = 'application/x-filecanvas-source';
const ID_PREFIX = 'application/x-filecanvas-id-';
const accepts = (e: React.DragEvent) =>
  e.dataTransfer.types.some((t) => t === NODES || t === SOURCE || t.startsWith(ID_PREFIX));
function draggedIds(e: React.DragEvent): string[] {
  try {
    const ids = JSON.parse(e.dataTransfer.getData(NODES) || '[]') as string[];
    return ids.length
      ? ids
      : e.dataTransfer.types
          .filter((t) => t.startsWith(ID_PREFIX))
          .map((t) => t.slice(ID_PREFIX.length));
  } catch {
    return [];
  }
}

// A tile reads its preview only once it is near the visible area. Opening a folder with
// thousands of files must not fire thousands of reads or keep thousands of images in memory.
function useNear(
  root: React.RefObject<HTMLElement | null>,
): [React.RefObject<HTMLDivElement | null>, boolean] {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (near || !element) return;
    if (typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setNear(true);
        observer.disconnect();
      },
      { root: root.current, rootMargin: '300px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [near]);
  return [ref, near];
}

// The handlers every row and tile shares. They stay the same object between renders and find
// their item through data-id, so selecting one of thousands of files redraws only what changed.
type ItemEvents = Pick<
  React.HTMLAttributes<HTMLDivElement>,
  | 'onFocus'
  | 'onClick'
  | 'onDoubleClick'
  | 'onContextMenu'
  | 'onDragStart'
  | 'onDragEnd'
  | 'onDragOver'
  | 'onDragLeave'
  | 'onDrop'
>;
interface ItemProps {
  node: CanvasNode;
  badge: string;
  summary?: FolderSummary;
  selected: boolean;
  tabStop: boolean;
  state: string;
  events: ItemEvents;
}
const itemAttributes = ({ node, selected, tabStop, events }: ItemProps) => ({
  role: 'option' as const,
  'aria-selected': selected,
  'aria-label': node.name,
  'data-testid': 'view-item',
  'data-id': node.id,
  'data-name': node.name,
  tabIndex: tabStop ? 0 : -1,
  draggable: true,
  ...events,
});

const Tile = memo(function Tile({
  previews,
  root,
  ...item
}: ItemProps & { previews: boolean; root: React.RefObject<HTMLElement | null> }) {
  const { node, badge, summary } = item;
  const [ref, near] = useNear(root);
  const folder = node.kind === 'folder';
  return (
    <div
      ref={ref}
      {...itemAttributes(item)}
      className={`canvas-card tile ${folder ? 'is-folder' : ''} ${item.state}`}
    >
      <span className="card-type" title={folder ? '文件夹' : fileInfo(node.name).description}>
        {node.reviewDelete ? '待删除候选 · 未删除' : folder ? '' : fileInfo(node.name).shortLabel}
      </span>
      {badge && <span className="pending-badge card-pending">{badge}</span>}
      {folder ? (
        <FolderVisual summary={summary} name={node.name} />
      ) : (
        <CardVisual node={node} previews={previews && near} />
      )}
      <span className="card-name" title={node.name}>
        {node.name}
      </span>
      <FileFacts node={node} summary={summary} />
    </div>
  );
});

const ListRow = memo(function ListRow({
  depth,
  expanded,
  onToggle,
  onInspect,
  ...item
}: ItemProps & {
  depth: number;
  expanded: boolean;
  onToggle(id: string): void;
  onInspect(id: string): void;
}) {
  const { node, badge, summary } = item;
  const folder = node.kind === 'folder';
  return (
    <div
      {...itemAttributes(item)}
      className={`list-row ${item.state}`}
      data-depth={depth}
      style={{ ['--depth' as string]: depth }}
    >
      <span className="col-name">
        {folder ? (
          <button
            type="button"
            className="row-toggle"
            aria-label={expanded ? `收起 ${node.name}` : `展开 ${node.name}`}
            aria-expanded={expanded}
            onClick={() => onToggle(node.id)}
          >
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>
        ) : (
          <span className="row-toggle spacer" />
        )}
        <FileIcon name={node.name} folder={folder} open={expanded} size={18} />
        <span className="row-name" title={node.name}>
          {node.name}
        </span>
      </span>
      <span className="col-type">{folder ? '文件夹' : fileInfo(node.name).description}</span>
      <span className="col-size" title={summary && folderDescription(summary)}>
        {summary ? folderSize(summary) : formatSize(node.source?.size)}
      </span>
      <span className="col-date">{formatModified(node.source?.mtimeMs)}</span>
      <span className="col-status">
        {badge && <span className="pending-badge">{badge}</span>}
        <button
          className="row-preview"
          title={`预览 ${node.name}`}
          onClick={() => onInspect(node.id)}
        >
          <Eye size={15} />
        </button>
      </span>
    </div>
  );
});

interface Props {
  // Shown above the rows inside the scroller (the file sets).
  header?: ReactNode;
  mode: Exclude<ViewMode, 'canvas'>;
  nodes: NodeMap;
  rootPath: string;
  parentId: string | null;
  selected: string[];
  highlighted?: string | null;
  sortKey: SortKey;
  sortDir: SortDir;
  groupBy: GroupBy;
  onSort(key: SortKey, dir: SortDir): void;
  onGroupBy(by: GroupBy): void;
  zoom: number;
  previews: boolean;
  onZoom(scale: number): void;
  filter: string;
  filterResult: FilterResult | null;
  filterRef: React.RefObject<HTMLInputElement | null>;
  onFilterChange(query: string): void;
  onSelectMatches(): void;
  onSelect(ids: string[]): void;
  onEnter(id: string | null): void;
  onInspect(id: string): void;
  onOpen(id: string): void;
  onContextMenu(id: string, x: number, y: number, extras?: MenuItem[]): void;
  onBackgroundMenu(x: number, y: number, extras: MenuItem[]): void;
  onMove(ids: string[], parentId: string | null): void;
  onImport(paths: string[], parentId: string | null): Promise<void>;
  onBrowse(): void;
  onCreate(): void;
}

// Tiles, groups and list: the same plan as the canvas, shown in a flat, sorted order. Clicking
// selects (and explains a file), double-click enters a folder or opens a file, dragging onto a
// folder moves, and the right-click menu is the canvas one. Positions on the canvas are never
// touched, so switching back finds every card where it was.
export function ListingView(props: Props) {
  const { mode, nodes, rootPath, parentId, selected, sortKey, sortDir } = props;
  const folderSummaries = useMemo(() => summarizeFolders(nodes), [nodes]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [hover, setHover] = useState<string | null | undefined>(undefined);
  const [focusId, setFocusId] = useState<string | null>(null);
  const anchor = useRef<string | null>(null);
  const dragging = useRef<string[]>([]);
  const scroller = useRef<HTMLDivElement>(null);
  const latest = useRef({ zoom: props.zoom, onZoom: props.onZoom });
  latest.current = { zoom: props.zoom, onZoom: props.onZoom };

  const level = useMemo(
    () => sortNodes(children(nodes, parentId), sortKey, sortDir),
    [nodes, parentId, sortKey, sortDir],
  );
  const rows = useMemo(
    () => (mode === 'list' ? listRows(nodes, parentId, open, sortKey, sortDir) : []),
    [mode, nodes, parentId, open, sortKey, sortDir],
  );
  const sections = useMemo(
    () => (mode === 'groups' ? groupNodes(nodes, rootPath, level, props.groupBy) : []),
    [mode, nodes, rootPath, level, props.groupBy],
  );
  const visible: CanvasNode[] = useMemo(
    () =>
      mode === 'list'
        ? rows.map((r) => r.node)
        : mode === 'groups'
          ? sections.filter((s) => !collapsed.has(s.key)).flatMap((s) => s.items)
          : level,
    [mode, rows, sections, collapsed, level],
  );
  const ids = useMemo(() => visible.map((n) => n.id), [visible]);
  const badges = useMemo(
    () => new Map(visible.map((n) => [n.id, pendingLabel(nodes, rootPath, n)])),
    [visible, nodes, rootPath],
  );
  const tabStop = focusId && ids.includes(focusId) ? focusId : ids[0];
  const zoom = mode === 'list' ? 1 + (props.zoom - 1) * 0.5 : props.zoom;

  // Ctrl + wheel resizes like on the canvas (native listener: React's onWheel is passive).
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let carried = 0;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      carried += event.deltaY;
      if (Math.abs(carried) < 40) return;
      const direction = carried < 0 ? 1 : -1;
      carried = 0;
      latest.current.onZoom(latest.current.zoom + direction * ICON_SCALE_STEP);
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, []);
  // A recommended destination is revealed: its folders open in the list, then it scrolls into view.
  useEffect(() => {
    const target = props.highlighted;
    if (!target || !nodes[target]) return;
    if (mode === 'list')
      setOpen((old) => {
        const next = new Set(old);
        for (let id = nodes[target].parentId; id && nodes[id]; id = nodes[id].parentId)
          if (id !== parentId) next.add(id);
        return next;
      });
    requestAnimationFrame(() =>
      scroller.current
        ?.querySelector(`[data-id="${CSS.escape(target)}"]`)
        ?.scrollIntoView({ block: 'nearest' }),
    );
  }, [props.highlighted]);

  type Mods = { shiftKey: boolean; ctrlKey: boolean; metaKey?: boolean };
  function select(node: CanvasNode, event: Mods) {
    if (event.shiftKey && anchor.current && ids.includes(anchor.current)) {
      const a = ids.indexOf(anchor.current),
        b = ids.indexOf(node.id);
      props.onSelect(ids.slice(Math.min(a, b), Math.max(a, b) + 1));
    } else if (event.ctrlKey || event.metaKey) {
      anchor.current = node.id;
      props.onSelect(
        selected.includes(node.id)
          ? selected.filter((id) => id !== node.id)
          : [...selected, node.id],
      );
    } else {
      anchor.current = node.id;
      props.onSelect([node.id]);
    }
  }
  // The canvas never targets the items being moved or what they contain; neither do these.
  const blocked = (moving: string[], destination: string | null) =>
    destination !== null && moving.some((id) => isDescendant(nodes, destination, id));
  function drop(e: React.DragEvent, destination: string | null) {
    e.preventDefault();
    e.stopPropagation();
    setHover(undefined);
    const moving = draggedIds(e);
    if (moving.length) {
      if (blocked(moving, destination)) return;
      if (moving.some((id) => nodes[id] && nodes[id].parentId !== destination))
        props.onMove(moving, destination);
      return;
    }
    try {
      const paths = JSON.parse(e.dataTransfer.getData(SOURCE) || '[]') as string[];
      if (paths.length) void props.onImport(paths, destination);
    } catch {}
  }
  function over(e: React.DragEvent, destination: string | null) {
    if (!accepts(e)) return;
    if (blocked(dragging.current, destination)) {
      e.stopPropagation();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = e.dataTransfer.types.includes(NODES) ? 'move' : 'copy';
    if (hover !== destination) setHover(destination);
  }
  // A folder takes what is dropped on it; a file stands for the level it sits in, so dropping
  // on a nested file moves into that folder and dropping on a top-level file moves out to the level.
  const destinationOf = (node: CanvasNode) => (node.kind === 'folder' ? node.id : node.parentId);
  const onButton = (e: React.MouseEvent) => !!(e.target as HTMLElement).closest('button');
  const actions = {
    focus: (node: CanvasNode) => setFocusId(node.id),
    click: (node: CanvasNode, e: React.MouseEvent) => {
      if (!onButton(e)) select(node, e);
    },
    doubleClick: (node: CanvasNode, e: React.MouseEvent) => {
      if (onButton(e)) return;
      node.kind === 'folder' ? props.onEnter(node.id) : props.onOpen(node.id);
    },
    contextMenu: (node: CanvasNode, e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (!selectedSet.has(node.id)) props.onSelect([node.id]);
      nodeMenu(node, e.clientX, e.clientY);
    },
    dragStart: (node: CanvasNode, e: React.DragEvent) => {
      const base = selectedSet.has(node.id) ? selected : [node.id];
      if (!selectedSet.has(node.id)) props.onSelect([node.id]);
      const moving = topLevelSelection(nodes, base);
      dragging.current = moving;
      e.dataTransfer.setData(NODES, JSON.stringify(moving));
      e.dataTransfer.effectAllowed = 'copyMove';
    },
    over: (node: CanvasNode, e: React.DragEvent) => over(e, destinationOf(node)),
    drop: (node: CanvasNode, e: React.DragEvent) => drop(e, destinationOf(node)),
    toggle: toggleFolder,
    inspect: props.onInspect,
  };
  const current = useRef({ nodes, actions });
  current.current = { nodes, actions };
  const { events, onToggle, onInspect } = useMemo(() => {
    const on =
      <E extends React.SyntheticEvent>(run: (node: CanvasNode, e: E) => void) =>
      (e: E) => {
        const node = current.current.nodes[(e.currentTarget as HTMLElement).dataset.id!];
        if (node) run(node, e);
      };
    const events: ItemEvents = {
      onFocus: on((node) => current.current.actions.focus(node)),
      onClick: on((node, e: React.MouseEvent) => current.current.actions.click(node, e)),
      onDoubleClick: on((node, e: React.MouseEvent) =>
        current.current.actions.doubleClick(node, e),
      ),
      onContextMenu: on((node, e: React.MouseEvent) =>
        current.current.actions.contextMenu(node, e),
      ),
      onDragStart: on((node, e: React.DragEvent) => current.current.actions.dragStart(node, e)),
      onDragEnd: () => {
        dragging.current = [];
        setHover(undefined);
      },
      onDragOver: on((node, e: React.DragEvent) => current.current.actions.over(node, e)),
      onDragLeave: (e: React.DragEvent) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setHover(undefined);
      },
      onDrop: on((node, e: React.DragEvent) => current.current.actions.drop(node, e)),
    };
    return {
      events,
      onToggle: (id: string) => current.current.actions.toggle(id),
      onInspect: (id: string) => current.current.actions.inspect(id),
    };
  }, []);
  function itemProps(node: CanvasNode): ItemProps {
    const hit = !!props.filterResult?.matches.has(node.id),
      dim = !!props.filterResult && !hit && !props.filterResult.inside.get(node.id);
    return {
      node,
      badge: badges.get(node.id) ?? '',
      summary: node.kind === 'folder' ? folderSummaries.get(node.id) : undefined,
      selected: selectedSet.has(node.id),
      tabStop: tabStop === node.id,
      state: [
        selectedSet.has(node.id) ? 'selected' : '',
        hover === node.id ? 'drop-target' : '',
        props.highlighted === node.id ? 'recommended-target' : '',
        dim ? 'dimmed' : '',
        hit ? 'filter-hit' : '',
      ].join(' '),
      events,
    };
  }
  function keyboard(e: React.KeyboardEvent) {
    const current = (e.target as HTMLElement).closest<HTMLElement>('[data-id]');
    if (!current) return;
    const id = current.dataset.id!,
      node = nodes[id],
      index = ids.indexOf(id);
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      e.stopPropagation();
      const box = current.getBoundingClientRect();
      nodeMenu(node, box.left + 24, box.top + 24);
      return;
    }
    const columns =
      mode === 'list'
        ? 1
        : Math.max(
            1,
            Array.from(current.parentElement?.children ?? []).filter(
              (c) => (c as HTMLElement).offsetTop === current.offsetTop,
            ).length,
          );
    let next = index;
    if (e.key === 'ArrowDown') next = index + columns;
    else if (e.key === 'ArrowUp') next = index - columns;
    else if (e.key === 'ArrowRight' && mode !== 'list') next = index + 1;
    else if (e.key === 'ArrowLeft' && mode !== 'list') next = index - 1;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = ids.length - 1;
    else if (e.key === 'ArrowRight' && mode === 'list' && node.kind === 'folder') {
      setOpen(new Set(open).add(id));
      e.preventDefault();
      return;
    } else if (e.key === 'ArrowLeft' && mode === 'list' && open.has(id)) {
      const closed = new Set(open);
      closed.delete(id);
      setOpen(closed);
      e.preventDefault();
      return;
    } else if (e.key === 'Enter') {
      e.preventDefault();
      node.kind === 'folder' ? props.onEnter(id) : props.onInspect(id);
      return;
    } else if (e.key === ' ') {
      e.preventDefault();
      select(node, { ctrlKey: true, shiftKey: false });
      return;
    } else return;
    e.preventDefault();
    next = Math.max(0, Math.min(ids.length - 1, next));
    if (next === index) return;
    const to = nodes[ids[next]];
    scroller.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(to.id)}"]`)?.focus();
    if (e.shiftKey && anchor.current) select(to, e);
    else if (!e.ctrlKey) {
      anchor.current = to.id;
      props.onSelect([to.id]);
    }
  }

  const tile = (node: CanvasNode) => (
    <Tile key={node.id} {...itemProps(node)} previews={props.previews} root={scroller} />
  );
  function head(key: SortKey) {
    const active = sortKey === key;
    return (
      <button
        type="button"
        className={`list-sort ${active ? 'active' : ''}`}
        aria-sort={active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
        onClick={() => props.onSort(key, active && sortDir === 'asc' ? 'desc' : 'asc')}
      >
        {SORT_LABEL[key]}
        {active && (sortDir === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />)}
      </button>
    );
  }
  const folderIds = useMemo(
    () =>
      Object.values(nodes)
        .filter(
          (n) =>
            n.kind === 'folder' &&
            n.id !== parentId &&
            (parentId === null || isDescendant(nodes, n.id, parentId)),
        )
        .slice(0, 200)
        .map((n) => n.id),
    [nodes, parentId],
  );
  const ModeIcon = VIEW_ICON[mode];
  const empty = !level.length;
  function toggleFolder(id: string) {
    setOpen((old) => {
      const next = new Set(old);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }
  function nodeMenu(node: CanvasNode, x: number, y: number) {
    props.onContextMenu(
      node.id,
      x,
      y,
      mode === 'list' && node.kind === 'folder'
        ? [
            {
              label: open.has(node.id) ? '收起文件夹' : '在列表中展开',
              icon: <ChevronsUpDown size={14} />,
              onClick: () => toggleFolder(node.id),
            },
          ]
        : [],
    );
  }
  function backgroundItems(): MenuItem[] {
    return [
      {
        label: props.filterResult ? '选中匹配项' : '全选当前层',
        shortcut: 'Ctrl+A',
        disabled: props.filterResult ? !props.filterResult.matches.size : empty,
        onClick: () =>
          props.filterResult ? props.onSelectMatches() : props.onSelect(level.map((n) => n.id)),
      },
      ...(mode === 'list'
        ? [
            {
              label: open.size ? '收起所有文件夹' : '展开文件夹',
              icon: <ChevronsUpDown size={14} />,
              group: true,
              disabled: !folderIds.length,
              onClick: () => setOpen(open.size ? new Set() : new Set(folderIds)),
            },
          ]
        : []),
      { label: '添加文件', icon: <FolderOpen size={14} />, onClick: props.onBrowse },
    ];
  }

  return (
    <>
      <div className="canvas-tools">
        <span>
          <ModeIcon size={13} />
          {VIEW_LABEL[mode]} · {level.length} 项
        </span>
        <div className="canvas-filter">
          <Search size={13} />
          <input
            ref={props.filterRef}
            aria-label="筛选当前层文件"
            placeholder="筛选文件名 (Ctrl+F)"
            value={props.filter}
            onChange={(e) => props.onFilterChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                props.onFilterChange('');
                e.currentTarget.blur();
              }
              if (e.key === 'Enter') props.onSelectMatches();
            }}
          />
          {props.filterResult && (
            <>
              <span className="filter-count">{props.filterResult.matches.size} 项匹配</span>
              <button
                className="text-button"
                disabled={!props.filterResult.matches.size}
                onClick={props.onSelectMatches}
              >
                选中匹配项
              </button>
            </>
          )}
          {props.filter && (
            <button
              className="icon-button"
              aria-label="清除筛选"
              onClick={() => props.onFilterChange('')}
            >
              <X size={12} />
            </button>
          )}
        </div>
        <div>
          {mode === 'groups' && (
            <label className="tool-select">
              分组
              <select
                aria-label="分组方式"
                value={props.groupBy}
                onChange={(e) => props.onGroupBy(e.target.value as GroupBy)}
              >
                {GROUP_BYS.map((by) => (
                  <option key={by} value={by}>
                    {GROUP_LABEL[by]}
                  </option>
                ))}
              </select>
            </label>
          )}
          {mode !== 'list' && (
            <>
              <label className="tool-select">
                排序
                <select
                  aria-label="排序方式"
                  value={sortKey}
                  onChange={(e) => props.onSort(e.target.value as SortKey, sortDir)}
                >
                  {SORT_KEYS.map((key) => (
                    <option key={key} value={key}>
                      {SORT_LABEL[key]}
                    </option>
                  ))}
                </select>
              </label>
              <button
                className="icon-button"
                aria-label={sortDir === 'asc' ? '当前升序，点击改为降序' : '当前降序，点击改为升序'}
                title={sortDir === 'asc' ? '升序' : '降序'}
                onClick={() => props.onSort(sortKey, sortDir === 'asc' ? 'desc' : 'asc')}
              >
                {sortDir === 'asc' ? <ArrowUp size={14} /> : <ArrowDown size={14} />}
              </button>
            </>
          )}
          <button
            className="text-button"
            aria-haspopup="menu"
            onClick={(e) => {
              const box = e.currentTarget.getBoundingClientRect();
              props.onBackgroundMenu(box.left, box.bottom + 4, backgroundItems());
            }}
          >
            视图选项 <ChevronDown size={13} />
          </button>
        </div>
      </div>
      <div
        ref={scroller}
        className={`canvas-scroll listing-scroll ${hover === null ? 'external-drag' : ''}`}
        tabIndex={0}
        onContextMenu={(e) => {
          if ((e.target as HTMLElement).closest('[data-id], button, input, select')) return;
          e.preventDefault();
          e.stopPropagation();
          props.onBackgroundMenu(e.clientX, e.clientY, backgroundItems());
        }}
        onClick={(e) => {
          if (!(e.target as HTMLElement).closest('[data-id], button, select, label'))
            props.onSelect([]);
        }}
        onDragOver={(e) => over(e, parentId)}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setHover(undefined);
        }}
        onDrop={(e) => drop(e, parentId)}
        onKeyDown={(e) => {
          if (
            e.target === e.currentTarget &&
            (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))
          ) {
            e.preventDefault();
            e.stopPropagation();
            const box = e.currentTarget.getBoundingClientRect();
            props.onBackgroundMenu(box.left + 24, box.top + 24, backgroundItems());
          } else keyboard(e);
        }}
      >
        {props.header}
        {empty ? (
          <div className="canvas-empty listing-empty">
            <FileIcon name="" folder size={54} />
            <h2>这一层还没有文件</h2>
            <p>添加文件，或把文件拖到这里。</p>
            <button className="button" onClick={props.onBrowse}>
              添加文件
            </button>
            <button className="button" onClick={props.onCreate}>
              <FolderPlus size={15} />
              新建文件夹
            </button>
          </div>
        ) : mode === 'tiles' ? (
          <div className="listing-zoom" style={{ zoom }}>
            <div
              className="tile-grid"
              role="listbox"
              aria-multiselectable="true"
              aria-label="文件平铺"
            >
              {level.map(tile)}
            </div>
          </div>
        ) : mode === 'groups' ? (
          <div className="listing-zoom" style={{ zoom }}>
            {sections.map((section) => {
              const closed = collapsed.has(section.key);
              return (
                <section className="tile-group" key={section.key} aria-label={section.label}>
                  <button
                    type="button"
                    className="group-head"
                    aria-expanded={!closed}
                    onClick={() => {
                      const next = new Set(collapsed);
                      closed ? next.delete(section.key) : next.add(section.key);
                      setCollapsed(next);
                    }}
                  >
                    {closed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
                    <strong>{section.label}</strong>
                    <span>{section.items.length}</span>
                  </button>
                  {!closed && (
                    <div
                      className="tile-grid"
                      role="listbox"
                      aria-multiselectable="true"
                      aria-label={section.label}
                    >
                      {section.items.map(tile)}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        ) : (
          <div className="listing-zoom list-wrap" style={{ zoom }}>
            <div className="list-head">
              <span className="col-name">{head('name')}</span>
              <span className="col-type">{head('type')}</span>
              <span className="col-size">{head('size')}</span>
              <span className="col-date">{head('modified')}</span>
              <span className="col-status">状态</span>
            </div>
            <div
              className="list-body"
              role="listbox"
              aria-multiselectable="true"
              aria-label="文件列表"
            >
              {rows.map(({ node, depth, expanded }) => (
                <ListRow
                  key={node.id}
                  {...itemProps(node)}
                  depth={depth}
                  expanded={expanded}
                  onToggle={onToggle}
                  onInspect={onInspect}
                />
              ))}
            </div>
          </div>
        )}
      </div>
      <div className="canvas-hint">
        <span>单击选择 · 双击打开 · 点击眼睛预览 · 拖到文件夹即可归类</span>
        <span>Ctrl+Z 撤销</span>
      </div>
    </>
  );
}
