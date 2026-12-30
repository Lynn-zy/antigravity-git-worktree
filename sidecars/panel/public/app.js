/**
 * Antigravity Git Graph 面板前端主协调入口。
 * 负责宿主主题同步、Workspace 被动跟随、挂起式长轮询、存储库列表切换、
 * 上下双区折叠与中缝拖拽、模态弹窗与轻提示系统，以及偏好防抖持久化。
 */

import { initThemeSync } from './modules/theme.js';
import {
  createTranslator,
  resolveLocale,
  translateApiError,
} from './modules/i18n.js';
import { createApiClient, ApiClientError } from './modules/api-client.js';
import { createChangesView } from './modules/changes-view.js';
import { createGraphView } from './modules/graph-view.js';
import { createReposView } from './modules/repos-view.js';
import { createProgressBar } from './modules/progress-bar.js';
import { CODICON_PATHS } from './modules/codicons.js';
import { resolveFileIconUrl } from './modules/file-icons.js';
import { createToastController } from './modules/toast.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const DEFAULT_SPLIT_RATIO = 0.42;
const MIN_SPLIT_RATIO = 0.15;
const MAX_SPLIT_RATIO = 0.85;
const INITIAL_GRAPH_LIMIT = 150;
const GRAPH_PAGE_STEP = 200;
const GRAPH_SOFT_LIMIT = 2000;
const EVENTS_WAIT_TIMEOUT_MS = 20000;
const WORKSPACE_BOOTSTRAP_TIMEOUT_MS = 1200;
const EMPTY_WORKSPACE_DEFER_MS = 180;

const clampSplitRatio = (value) => {
  if (!Number.isFinite(value)) return DEFAULT_SPLIT_RATIO;
  return Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, Number(value.toFixed(4))));
};

/**
 * 创建 16×16 Codicon 填充图标元素（无全局状态副作用）。
 *
 * @param {string} name `CODICON_PATHS` 中的图标名
 * @param {string} [extraClass=''] 追加 CSS 类名
 * @returns {SVGElement} 内联矢量图标 DOM 节点
 */
export const createIcon = (name, extraClass = '') => {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', extraClass ? `gw-icon ${extraClass}` : 'gw-icon');
  for (const entry of CODICON_PATHS[name]) {
    const pathEl = document.createElementNS(SVG_NS, 'path');
    if (typeof entry === 'string') {
      pathEl.setAttribute('d', entry);
    } else {
      pathEl.setAttribute('d', entry.d);
      pathEl.setAttribute('fill-rule', 'evenodd');
      pathEl.setAttribute('clip-rule', 'evenodd');
    }
    svg.append(pathEl);
  }
  return svg;
};

const currentThemeMode = () => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');

/**
 * 创建 16×16 文件类型图标（vscode-icons）元素，按当前明暗主题选取图标变体（无全局状态副作用）。
 *
 * @param {string} filePath 仓库内相对路径
 * @returns {HTMLImageElement} 文件图标节点，`data-file-path` 供主题切换时重新解析
 */
export const createFileIcon = (filePath) => {
  const img = document.createElement('img');
  img.className = 'gw-file-icon';
  img.alt = '';
  img.width = 16;
  img.height = 16;
  img.dataset.filePath = filePath;
  img.src = resolveFileIconUrl(filePath, currentThemeMode());
  return img;
};

/**
 * 将相对文件路径拆分为「文件名 + 目录」双段结构，在窄栏下优先压缩目录保留文件名完整可见。
 *
 * @param {string} filePath 文件相对路径；以 `/` 结尾的文件夹路径显示文件夹名与其上级目录
 * @param {string | null} [origPath=null] 重命名或复制时的源路径
 * @returns {HTMLElement} 拆分路径 DOM 容器（无全局副作用）
 */
export const createSplitPath = (filePath, origPath = null) => {
  const rawPath = typeof filePath === 'string' ? filePath : '';
  const safePath = rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
  const lastSlash = safePath.lastIndexOf('/');
  const fileName = lastSlash >= 0 ? safePath.slice(lastSlash + 1) : safePath;
  const dirPart = lastSlash > 0 ? safePath.slice(0, lastSlash) : '';

  const wrapper = document.createElement('span');
  wrapper.className = 'gw-split-path';

  const nameSpan = document.createElement('span');
  nameSpan.className = 'gw-file-name';
  nameSpan.textContent = fileName || safePath;
  wrapper.append(nameSpan);

  const dirDisplay = origPath
    ? (dirPart ? `${dirPart} ← ${origPath}` : `← ${origPath}`)
    : dirPart;

  if (dirDisplay) {
    const dirSpan = document.createElement('span');
    dirSpan.className = 'gw-file-dir';
    dirSpan.textContent = dirDisplay;
    wrapper.append(dirSpan);
  }

  return wrapper;
};

const readQueryParam = (key) => {
  try {
    return new URLSearchParams(window.location.search).get(key);
  } catch {
    return null;
  }
};

const safeReadLocalPrefs = () => {
  try {
    const raw = window.localStorage?.getItem('ag-git-graph:prefs');
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
};

const safeWriteLocalPrefs = (prefs) => {
  try {
    window.localStorage?.setItem('ag-git-graph:prefs', JSON.stringify(prefs));
  } catch {
    // sandbox="allow-scripts" 隔离 iframe 下禁止访问 localStorage 时静默跳过
  }
};

/**
 * 将宿主传入的工作区 URI 规范化为编码无关的比较键，消除 `%3A` 与 `:`、Windows 盘符/路径大小写及非根末尾斜杠差异。
 *
 * @param {string} uri 宿主传递的工作区 URI
 * @returns {string} 规范化比较键，非字符串或空白返回空字符串
 */
export const normalizeWorkspaceUriKey = (uri) => {
  if (typeof uri !== 'string') return '';
  const trimmed = uri.trim();
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }
  if (parsed.protocol !== 'file:') {
    return trimmed;
  }
  let decodedPath = parsed.pathname;
  try {
    decodedPath = decodeURIComponent(decodedPath);
  } catch {
    // 保留无法解码的原始百分号片段
  }
  decodedPath = decodedPath.replaceAll('\\', '/');
  const host = parsed.host ? parsed.host.toLowerCase() : '';
  if (!host && /^\/[a-zA-Z]:(?:\/|$)/.test(decodedPath)) {
    const lowered = decodedPath.toLowerCase();
    const cleanPath = lowered.length > 4
      ? lowered.replace(/\/+$/, '')
      : (lowered.length === 3 ? `${lowered}/` : lowered);
    return `file://${cleanPath}`;
  }
  const cleanPath = decodedPath.length > 1 ? decodedPath.replace(/\/+$/, '') : decodedPath;
  return `file://${host}${cleanPath}`;
};

/**
 * 按规范化比较键逐项判断两组工作区 URI 列表是否等价（保留顺序，因为默认仓库与工作树按传入顺序命中）。
 *
 * @param {string[]} a 工作区 URI 列表 A
 * @param {string[]} b 工作区 URI 列表 B
 * @returns {boolean} 两者是否指向相同顺序的工作区集合
 */
export const areWorkspaceUriListsEqual = (a, b) => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (normalizeWorkspaceUriKey(a[i]) !== normalizeWorkspaceUriKey(b[i])) return false;
  }
  return true;
};

/**
 * 协调宿主工作区首屏拉取、`onWorkspaceChange` 事件流与过渡性空列表防抖。
 * 宿主在新建对话分配 `conversationId` 重建 iframe 时，可能先推送空数组再在数毫秒后推送真实工作区；
 * 暂缓提交空列表可避免多余空快照与「未检测到 Git 仓库」空态闪现。
 *
 * @param {{
 *   hasHostBridge?: boolean,
 *   deferEmptyMs?: number,
 *   bootstrapTimeoutMs?: number,
 *   getWorkspaceUris?: (() => Promise<string[]>) | null,
 *   onLoadWorkspace: (uris: string[]) => void,
 *   scheduleTimer?: (fn: () => void, ms: number) => unknown,
 *   clearTimer?: (id: unknown) => void
 * }} options 宿主能力、防抖时长、时钟与快照加载回调
 * @returns {{
 *   handleWorkspaceChange: (nextUris: unknown) => void,
 *   boot: () => Promise<void>,
 *   dispose: () => void
 * }} 工作区启动与跟随控制器
 */
export const createWorkspaceBootstrapController = ({
  hasHostBridge = false,
  deferEmptyMs = EMPTY_WORKSPACE_DEFER_MS,
  bootstrapTimeoutMs = WORKSPACE_BOOTSTRAP_TIMEOUT_MS,
  getWorkspaceUris = null,
  onLoadWorkspace,
  scheduleTimer = (fn, ms) => window.setTimeout(fn, ms),
  clearTimer = (id) => window.clearTimeout(id),
}) => {
  let disposed = false;
  let workspaceEventHandled = false;
  let hasCommittedLoad = false;
  let committedUris = [];
  let pendingEmptyTimer = null;

  const clearPendingEmpty = () => {
    if (pendingEmptyTimer !== null) {
      clearTimer(pendingEmptyTimer);
      pendingEmptyTimer = null;
    }
  };

  const filterValidUris = (raw) => (
    Array.isArray(raw)
      ? raw.filter((item) => typeof item === 'string' && item.trim())
      : []
  );

  const commitLoad = (uris) => {
    if (disposed) return;
    clearPendingEmpty();
    if (hasCommittedLoad && areWorkspaceUriListsEqual(committedUris, uris)) {
      return;
    }
    hasCommittedLoad = true;
    committedUris = uris;
    onLoadWorkspace(uris);
  };

  const applyUris = (rawUris, { allowDeferEmpty = hasHostBridge } = {}) => {
    if (disposed) return;
    const normalized = filterValidUris(rawUris);
    if (normalized.length > 0) {
      commitLoad(normalized);
      return;
    }
    if (hasCommittedLoad && committedUris.length === 0) {
      clearPendingEmpty();
      return;
    }
    if (!allowDeferEmpty || deferEmptyMs <= 0) {
      commitLoad([]);
      return;
    }
    if (pendingEmptyTimer !== null) {
      return;
    }
    pendingEmptyTimer = scheduleTimer(() => {
      pendingEmptyTimer = null;
      commitLoad([]);
    }, deferEmptyMs);
  };

  const handleWorkspaceChange = (nextUris) => {
    workspaceEventHandled = true;
    applyUris(nextUris, { allowDeferEmpty: hasHostBridge });
  };

  const boot = async () => {
    if (typeof getWorkspaceUris !== 'function') {
      applyUris([], { allowDeferEmpty: false });
      return;
    }

    let timeoutId = null;
    const initialUris = await Promise.race([
      Promise.resolve().then(() => getWorkspaceUris()).catch(() => []),
      new Promise((resolve) => {
        timeoutId = scheduleTimer(() => {
          timeoutId = null;
          resolve(null);
        }, bootstrapTimeoutMs);
      }),
    ]);
    if (timeoutId !== null) {
      clearTimer(timeoutId);
      timeoutId = null;
    }
    if (disposed || workspaceEventHandled) {
      return;
    }
    if (Array.isArray(initialUris)) {
      applyUris(initialUris, { allowDeferEmpty: hasHostBridge });
      return;
    }
    // 已等满启动超时仍未收到宿主响应，直接提交空工作区展示空态
    applyUris([], { allowDeferEmpty: false });
  };

  const dispose = () => {
    disposed = true;
    clearPendingEmpty();
  };

  return {
    handleWorkspaceChange,
    boot,
    dispose,
  };
};

/**
 * 协调首屏打开、切仓与切回窗口时的后台静默 `fetch` 触发与同仓并发去重。
 * 冷却时间与写锁冲突由后端按 `gitCommonDir` 统一维护，前端仅跳过无效场景与同仓并发请求，
 * 静默忽略网络/鉴权异常，且不触发进度条或弹窗。
 *
 * @param {{
 *   fetchRemotes: (params: { worktreePath?: string | null, repoId?: string | null, background: boolean }) => Promise<any>,
 *   onRemoteUpdated?: (result: { revision?: number }, repo: object) => void,
 *   isBusy?: () => boolean,
 *   isHidden?: () => boolean,
 *   isDisabled?: () => boolean,
 *   getActiveRepo?: () => object | null
 * }} options 远端提取接口、状态检查回调与更新通知回调
 * @returns {{
 *   trigger: (repo: object | null | undefined) => Promise<{ fetched?: boolean, updated?: boolean, skipped?: string | null, errorCode?: string, revision?: number | null } | null>
 * }} 自动提取控制器
 */
export const createAutoFetchController = ({
  fetchRemotes,
  onRemoteUpdated = null,
  isBusy = () => false,
  isHidden = () => false,
  isDisabled = () => false,
  getActiveRepo = () => null,
}) => {
  const inFlightKeys = new Set();

  const trigger = async (repo) => {
    if (isDisabled() || isHidden() || isBusy()) {
      return null;
    }
    if (!repo || !Array.isArray(repo.remotes) || repo.remotes.length === 0) {
      return null;
    }
    const repoKey = repo.id || repo.worktreePath;
    if (!repoKey || inFlightKeys.has(repoKey)) {
      return null;
    }

    inFlightKeys.add(repoKey);
    try {
      const result = await fetchRemotes({
        worktreePath: repo.worktreePath ?? null,
        repoId: repo.id ?? null,
        background: true,
      });
      if (result?.updated && !isHidden() && !isBusy()) {
        const currentRepo = getActiveRepo();
        if (currentRepo && currentRepo.id === repo.id) {
          onRemoteUpdated?.(result, repo);
        }
      }
      return result ?? null;
    } catch {
      // 后台检测远端更新失败时静默忽略，避免断网或未配非交互凭据时弹出打扰提示
      return null;
    } finally {
      inFlightKeys.delete(repoKey);
    }
  };

  return { trigger };
};

const bootstrapPanel = () => {
  const appEl = document.getElementById('app');
  if (!appEl || window.__agGitGraphPanelInstalled) {
    return;
  }
  window.__agGitGraphPanelInstalled = true;

  const queryTheme = readQueryParam('theme');
  if (queryTheme === 'dark' || queryTheme === 'light') {
    document.documentElement.setAttribute('data-theme-mode', queryTheme);
  }

  initThemeSync({
    root: document.documentElement,
    win: window,
    onThemeChange: ({ mode }) => {
      for (const img of document.querySelectorAll('img.gw-file-icon')) {
        img.src = resolveFileIconUrl(img.dataset.filePath, mode);
      }
    },
  });

  const reposSectionEl = document.getElementById('section-repos');
  const globalBannersEl = document.getElementById('global-banners');
  const loadingStateEl = document.getElementById('loading-state');
  const loadingStateTextEl = document.getElementById('loading-state-text');
  const emptyStateEl = document.getElementById('empty-state');
  const emptyStateIconEl = document.getElementById('empty-state-icon');
  const emptyStateTitleEl = document.getElementById('empty-state-title');
  const emptyStateDescEl = document.getElementById('empty-state-desc');
  const dualPaneEl = document.getElementById('dual-pane');

  const changesSectionEl = document.getElementById('section-changes');
  const changesCollapseBtnEl = document.getElementById('changes-collapse-btn');
  const changesChevronEl = document.getElementById('changes-collapse-chevron');
  const changesTitleEl = document.getElementById('changes-section-title');
  const changesBodyEl = document.getElementById('section-changes-body');

  const sashEl = document.getElementById('pane-sash');

  const graphSectionEl = document.getElementById('section-graph');
  const graphCollapseBtnEl = document.getElementById('graph-collapse-btn');
  const graphChevronEl = document.getElementById('graph-collapse-chevron');
  const graphTitleEl = document.getElementById('graph-section-title');
  const graphHeaderEl = document.getElementById('graph-section-header');
  const graphToolbarEl = document.getElementById('graph-toolbar-actions');
  const graphSearchBarEl = document.getElementById('graph-search-bar');
  const graphBodyEl = document.getElementById('section-graph-body');

  const moreMenuEl = document.getElementById('graph-more-menu');
  const popoverEl = document.getElementById('commit-popover');
  const modalOverlayEl = document.getElementById('modal-overlay');
  const modalDialogEl = document.getElementById('modal-dialog');
  const toastContainerEl = document.getElementById('toast-container');
  const reposBodyEl = document.getElementById('section-repos-body');

  emptyStateIconEl.replaceChildren(createIcon('gitBranch'));

  // 进度条只表示用户发起的操作：写操作显示在「更改」标题栏底边（同 VS Code 源代码管理范围，结束后再留 300ms），
  // 从图表顶栏触发的同时显示在「图表」标题栏底边。文件变化等触发的后台刷新不显示，Agent 频繁写文件时标题栏不闪
  const changesProgress = createProgressBar(changesSectionEl.querySelector('.gw-section-header'), { hideDelayMs: 300 });
  const graphProgress = createProgressBar(graphHeaderEl);

  const localPrefs = safeReadLocalPrefs();
  const state = {
    workspaceUris: [],
    selectedRepoId: null,
    graphScope: null,
    graphLimit: INITIAL_GRAPH_LIMIT,
    prefLocale: localPrefs?.locale ?? 'auto',
    effectiveLocale: resolveLocale(localPrefs?.locale ?? 'auto'),
    splitRatio: clampSplitRatio(localPrefs?.splitRatio ?? DEFAULT_SPLIT_RATIO),
    changesCollapsed: false,
    graphCollapsed: false,
    snapshot: null,
    revision: 0,
    pendingOp: null,
    loadingMore: false,
    hasLoadedInitial: false,
    hasSyncedInitialPrefs: false,
    userOverrodeScope: false,
    userOverrodeLocale: false,
    userOverrodeSplit: false,
  };

  document.documentElement.lang = state.effectiveLocale;
  const getT = () => createTranslator(state.effectiveLocale);

  const persistLocalPrefs = () => {
    safeWriteLocalPrefs({
      locale: state.prefLocale,
      graphScope: state.graphScope ?? 'auto',
      splitRatio: state.splitRatio,
    });
  };

  const applyLocaleState = (nextLocale) => {
    const nextEffective = resolveLocale(nextLocale);
    const changed = state.prefLocale !== nextLocale || state.effectiveLocale !== nextEffective;
    state.prefLocale = nextLocale;
    state.effectiveLocale = nextEffective;
    document.documentElement.lang = state.effectiveLocale;
    return changed;
  };

  const apiClient = createApiClient({
    getLocale: () => state.effectiveLocale,
    getWorkspaceUris: () => state.workspaceUris,
  });

  // --- Toast 轻提示：就近显示在触发操作的控件旁 ---
  const { show: showToast } = createToastController({ layerEl: toastContainerEl, createIcon, getT });

  // --- 界面内 DOM 对话框（严禁使用 window.confirm / alert / prompt） ---
  let activeModalCleanup = null;

  const closeModal = () => {
    if (activeModalCleanup) {
      activeModalCleanup();
      activeModalCleanup = null;
    }
    modalOverlayEl.classList.add('hidden');
    modalDialogEl.className = 'gw-modal';
    modalDialogEl.replaceChildren();
  };

  const openModal = ({
    title,
    body,
    confirmLabel,
    cancelLabel,
    variant = 'default',
    selectOptions = null,
    onConfirm,
  }) => {
    closeModal();
    const prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    modalDialogEl.className = variant === 'danger' ? 'gw-modal is-danger' : 'gw-modal';

    const headerEl = document.createElement('div');
    headerEl.className = 'gw-modal-header';

    const iconEl = document.createElement('span');
    iconEl.className = 'gw-modal-icon';
    iconEl.setAttribute('aria-hidden', 'true');
    iconEl.append(createIcon(variant === 'danger' ? 'warning' : 'info'));

    const titleEl = document.createElement('h3');
    titleEl.id = 'modal-title';
    titleEl.className = 'gw-modal-title';
    titleEl.textContent = title;
    headerEl.append(iconEl, titleEl);

    const bodyEl = document.createElement('p');
    bodyEl.className = 'gw-modal-body';
    bodyEl.textContent = body;

    let selectEl = null;
    if (Array.isArray(selectOptions) && selectOptions.length > 0) {
      selectEl = document.createElement('select');
      selectEl.className = 'gw-modal-select';
      selectEl.dataset.testid = 'modal-select';
      for (const opt of selectOptions) {
        const optionEl = document.createElement('option');
        optionEl.value = opt.value;
        optionEl.textContent = opt.label;
        selectEl.append(optionEl);
      }
    }

    const actionsEl = document.createElement('div');
    actionsEl.className = 'gw-modal-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'gw-btn-secondary';
    cancelBtn.dataset.testid = 'modal-cancel-btn';
    cancelBtn.textContent = cancelLabel;
    cancelBtn.addEventListener('click', closeModal);

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = variant === 'danger' ? 'gw-btn-confirm is-danger' : 'gw-btn-confirm';
    confirmBtn.dataset.testid = 'modal-confirm-btn';
    confirmBtn.textContent = confirmLabel;
    confirmBtn.addEventListener('click', () => {
      const selectedValue = selectEl ? selectEl.value : undefined;
      closeModal();
      onConfirm?.(selectedValue);
    });

    actionsEl.append(cancelBtn, confirmBtn);

    if (selectEl) {
      modalDialogEl.replaceChildren(headerEl, bodyEl, selectEl, actionsEl);
    } else {
      modalDialogEl.replaceChildren(headerEl, bodyEl, actionsEl);
    }

    modalOverlayEl.classList.remove('hidden');

    const handleOverlayClick = (event) => {
      if (event.target === modalOverlayEl) {
        closeModal();
      }
    };
    const handleKeydown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeModal();
        return;
      }
      if (event.key === 'Tab') {
        const focusables = [...modalDialogEl.querySelectorAll('button, select, input, [tabindex]')];
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    modalOverlayEl.addEventListener('click', handleOverlayClick);
    document.addEventListener('keydown', handleKeydown);

    activeModalCleanup = () => {
      modalOverlayEl.removeEventListener('click', handleOverlayClick);
      document.removeEventListener('keydown', handleKeydown);
      if (prevFocused && prevFocused.isConnected) {
        prevFocused.focus({ preventScroll: true });
      }
    };

    if (selectEl) {
      selectEl.focus();
    } else if (variant === 'danger') {
      cancelBtn.focus();
    } else {
      confirmBtn.focus();
    }
  };

  // --- 局部重渲染键盘保焦 ---
  const captureFocus = (container) => {
    const activeEl = document.activeElement;
    if (!activeEl || !container.contains(activeEl)) return null;
    let wasFocusVisible = false;
    try {
      wasFocusVisible = activeEl.matches(':focus-visible');
    } catch {
      wasFocusVisible = false;
    }
    if (!wasFocusVisible) return null;

    const focusId = activeEl.getAttribute('data-focus-id');
    const rowEl = activeEl.closest('[data-focus-group]');
    return {
      focusId,
      wasFocusVisible: true,
      group: rowEl?.getAttribute('data-focus-group') ?? null,
      index: rowEl ? Number(rowEl.getAttribute('data-focus-index')) : null,
    };
  };

  const restoreFocus = (container, savedFocus) => {
    if (!savedFocus?.wasFocusVisible) return;
    let target = null;

    if (savedFocus.focusId) {
      const candidates = container.querySelectorAll('[data-focus-id]');
      for (const candidate of candidates) {
        if (candidate.getAttribute('data-focus-id') === savedFocus.focusId) {
          target = candidate;
          break;
        }
      }
    }
    const foundById = target !== null;

    if (!target && savedFocus.group && Number.isFinite(savedFocus.index)) {
      const groupRows = [...container.querySelectorAll(`.gw-file-row[data-focus-group="${savedFocus.group}"]`)];
      if (groupRows.length > 0) {
        // 长列表只渲染可视区附近的行，按行号匹配而不是按已渲染行的位置；原行号已不存在时落到最后一个已渲染行
        target = groupRows.find((row) => Number(row.dataset.focusIndex) === savedFocus.index) ?? groupRows.at(-1);
      } else {
        target = container.querySelector(`[data-testid="group-toggle-${savedFocus.group}"]`)
          ?? container.querySelector('.gw-file-row, .gw-group-toggle');
      }
    }

    if (target instanceof HTMLElement && !target.hasAttribute('disabled')) {
      // 行尾按钮与分组标题上的按钮只在所在行、标题获得焦点或悬停时显示，隐藏时 focus() 无效：
      // 先聚焦所在行（分组标题没有可聚焦的外层，改为聚焦标题里的折叠按钮）让按钮显示出来
      if (target.getClientRects().length === 0) {
        const revealer = target.parentElement?.closest('[data-focus-id]')
          ?? target.closest('.gw-group-header')?.querySelector('[data-focus-id]');
        revealer?.focus({ preventScroll: true });
      }
      target.focus({ preventScroll: true });
      // 原元素已不在（如暂存后该行移到别的分组），焦点落到同位置的行；上方分组增高时这一行可能被挤出可视区
      if (!foundById) target.scrollIntoView({ block: 'nearest' });
    }
  };

  // --- 偏好防抖持久化（graphScope / splitRatio）与语言即时持久化 ---
  let pendingPrefsPatch = {};
  let prefsDebounceTimer = null;
  let inFlightLocaleSaves = 0;
  let needsLocaleResyncAfterSave = false;

  const scheduleSavePreferences = (patch, delayMs = 180) => {
    pendingPrefsPatch = { ...pendingPrefsPatch, ...patch };
    persistLocalPrefs();
    if (prefsDebounceTimer !== null) {
      window.clearTimeout(prefsDebounceTimer);
    }
    prefsDebounceTimer = window.setTimeout(() => {
      const payload = pendingPrefsPatch;
      pendingPrefsPatch = {};
      prefsDebounceTimer = null;
      void apiClient.savePreferences(payload).catch(() => {
        // 偏好写入失败不打断用户当前工作流
      });
    }, delayMs);
  };

  const saveLocalePreference = (nextLocale) => {
    persistLocalPrefs();
    inFlightLocaleSaves += 1;
    void apiClient.savePreferences({ locale: nextLocale })
      .catch(() => {
        // 语言偏好写入失败不打断用户当前工作流
      })
      .finally(() => {
        inFlightLocaleSaves = Math.max(0, inFlightLocaleSaves - 1);
        if (inFlightLocaleSaves === 0 && needsLocaleResyncAfterSave) {
          needsLocaleResyncAfterSave = false;
          if (!document.hidden && state.hasLoadedInitial && !snapshotAbortController && !state.pendingOp) {
            void loadSnapshot({ forceRefresh: false });
          }
        }
      });
  };

  const applySyncedLocale = (incomingLocale, { shouldRender = true } = {}) => {
    if (typeof incomingLocale !== 'string' || !incomingLocale) return false;
    if (inFlightLocaleSaves > 0) {
      // 本地语言写盘在途期间收到不同服务端语言时，等本地写盘落定后再以服务端权威状态对账，避免旧回显覆写或丢事件
      if (incomingLocale !== state.prefLocale) {
        needsLocaleResyncAfterSave = true;
      }
      return false;
    }
    const changed = applyLocaleState(incomingLocale);
    if (!changed) return false;
    persistLocalPrefs();
    if (shouldRender) {
      renderAll();
    }
    return true;
  };

  // --- 宿主文件打开 ---
  const openFileInHost = (file, anchorEl) => {
    if (!file || file.existsInWorktree === false) return;
    const t = getT();
    if (typeof window.sidecar?.ui?.toggleAuxPane === 'function' && file.fileUri) {
      window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: file.fileUri });
      return;
    }
    showToast(t('graph.standaloneFilePreviewNotice'), 'info', { anchor: anchorEl });
  };

  // --- 业务请求与状态刷新 ---
  let snapshotAbortController = null;
  let snapshotRequestSeq = 0;
  let eventsAbortController = null;
  let eventsLoopToken = 0;
  let eventsLoopActive = false;
  let eventsRestartTimer = null;
  let eventsBackoffMs = 1200;
  let pendingLayoutSync = false;

  const abortEventsWait = () => {
    eventsLoopToken += 1;
    eventsLoopActive = false;
    if (eventsRestartTimer !== null) {
      window.clearTimeout(eventsRestartTimer);
      eventsRestartTimer = null;
    }
    if (eventsAbortController) {
      eventsAbortController.abort();
      eventsAbortController = null;
    }
  };

  const handleApiError = (err, anchor = null) => {
    if (err?.name === 'AbortError') return;
    if (err instanceof ApiClientError) {
      showToast(err.message, 'error', { detail: err.detail, anchor });
      return;
    }
    const t = getT();
    showToast(translateApiError({ message: err?.message }, t.locale), 'error', { anchor });
  };

  /**
   * 串行执行一次写操作并刷新快照。成功时不提示（同 VS Code，面板本身的变化就是反馈），失败提示显示在 `anchor` 控件旁。
   * 执行期间「更改」标题栏底边显示进度条；从图表顶栏触发的操作同时在「图表」标题栏底边显示。
   *
   * @param {string} opName 写操作名（同时作为 `pendingOp` 驱动按钮忙碌态）
   * @param {() => Promise<void>} fn 实际请求
   * @param {Element | null} anchor 触发该操作的控件，提示就近显示
   * @returns {Promise<boolean>} 请求是否成功
   */
  const runMutation = async (opName, fn, anchor) => {
    if (state.pendingOp) return false;
    state.pendingOp = opName;
    const endProgress = [changesProgress.begin(), ...(graphSectionEl.contains(anchor) ? [graphProgress.begin()] : [])];
    abortEventsWait();
    renderAll();
    let ranSnapshot = false;
    try {
      await fn();
      ranSnapshot = true;
      await loadSnapshot({ forceRefresh: false, toastAnchor: anchor });
      return true;
    } catch (err) {
      handleApiError(err, anchor);
      if (!ranSnapshot) {
        restartEventsWaitLoop();
      }
      return false;
    } finally {
      for (const end of endProgress) end();
      state.pendingOp = null;
      renderAll();
      drainPendingLayoutSync();
    }
  };

  const runPushOrPublish = (repo, anchor, explicitRemote = null) => {
    const t = getT();
    const remotes = Array.isArray(repo?.remotes) ? repo.remotes : [];
    if (remotes.length === 0) {
      showToast(translateApiError({ code: 'NO_REMOTE' }, t.locale), 'error', { anchor });
      return;
    }

    const isPublish = !repo.upstream;
    if (isPublish && !explicitRemote && remotes.length >= 2) {
      openModal({
        title: t('modal.chooseRemote.title'),
        body: t('modal.chooseRemote.body', { branch: repo.branch || '' }),
        confirmLabel: t('modal.chooseRemote.confirm'),
        cancelLabel: t('modal.cancel'),
        selectOptions: remotes.map((remoteName) => ({ value: remoteName, label: remoteName })),
        onConfirm: (selectedRemote) => {
          if (selectedRemote) {
            runPushOrPublish(repo, anchor, selectedRemote);
          }
        },
      });
      return;
    }

    const targetRemote = isPublish ? (explicitRemote || remotes[0]) : undefined;
    void runMutation(isPublish ? 'publish' : 'push', async () => {
      const payload = targetRemote
        ? { worktreePath: repo.worktreePath, remote: targetRemote }
        : { worktreePath: repo.worktreePath };
      await apiClient.pushBranch(payload);
    }, anchor);
  };

  const runSync = (repo, anchor) => runMutation('sync', () => apiClient.syncBranch({ worktreePath: repo.worktreePath }), anchor);

  const changesView = createChangesView(
    {
      bodyEl: changesBodyEl,
      sectionTitleEl: changesTitleEl,
    },
    {
      createIcon,
      createFileIcon,
      createSplitPath,
      captureFocus,
      restoreFocus,
      openModal,
      onOpenFile: openFileInHost,
      onStage: async ({ worktreePath, all, paths }) => {
        await runMutation('stage', async () => {
          const payload = all ? { worktreePath, all: true } : { worktreePath, all: false, paths };
          await apiClient.stageChanges(payload);
        }, commitButtonEl);
      },
      onUnstage: async ({ worktreePath, all, paths }) => {
        await runMutation('unstage', async () => {
          const payload = all ? { worktreePath, all: true } : { worktreePath, all: false, paths };
          await apiClient.unstageChanges(payload);
        }, commitButtonEl);
      },
      onDiscard: async ({ worktreePath, allTracked, paths, untracked }) => {
        await runMutation('discard', async () => {
          const payload = allTracked
            ? { worktreePath, allTracked: true, untracked: false }
            : { worktreePath, allTracked: false, paths, untracked };
          await apiClient.discardChanges(payload);
        }, commitButtonEl);
      },
      onCommit: ({ worktreePath, message, autoStageAll }) => runMutation('commit', async () => {
        await apiClient.commitChanges({ worktreePath, message, autoStageAll });
        changesView.clearDraft();
      }, commitButtonEl),
      onPublish: (repo) => runPushOrPublish(repo, commitButtonEl),
      onSync: (repo) => runSync(repo, commitButtonEl),
    },
  );
  // 上区操作（提交、暂存、推送等）的提示统一显示在提交按钮下方
  const commitButtonEl = document.getElementById('commit-primary-btn');

  const handleManualRefresh = async (anchor) => {
    if (state.pendingOp) return;
    graphView.clearDetailCache();
    // 刷新同时重新读取更改列表与提交图表，两个标题栏都显示进度条
    const endProgress = [changesProgress.begin(), graphProgress.begin()];
    try {
      await loadSnapshot({ forceRefresh: true, toastAnchor: anchor });
    } finally {
      for (const end of endProgress) end();
    }
  };

  const graphView = createGraphView(
    {
      headerEl: graphHeaderEl,
      sectionTitleEl: graphTitleEl,
      toolbarActionsEl: graphToolbarEl,
      searchBarEl: graphSearchBarEl,
      bodyEl: graphBodyEl,
      moreMenuEl,
      popoverEl,
    },
    {
      createIcon,
      createFileIcon,
      createSplitPath,
      captureFocus,
      restoreFocus,
      showToast,
      onOpenFile: openFileInHost,
      onToggleScope: (nextScope) => {
        state.userOverrodeScope = true;
        state.graphScope = nextScope;
        state.graphLimit = INITIAL_GRAPH_LIMIT;
        scheduleSavePreferences({ graphScope: nextScope }, 80);
        void loadSnapshot({ forceRefresh: false, toastAnchor: graphHeaderEl });
      },
      onFetch: (repo) => runMutation('fetch', () => apiClient.fetchRemotes({
        worktreePath: repo.worktreePath ?? null,
        repoId: repo.id ?? null,
      }), graphHeaderEl),
      onPull: (repo) => runMutation('pull', () => apiClient.pullBranch({ worktreePath: repo.worktreePath }), graphHeaderEl),
      onPushOrPublish: (repo) => runPushOrPublish(repo, graphHeaderEl),
      onRefresh: () => handleManualRefresh(graphHeaderEl),
      onLoadMore: async () => {
        if (state.loadingMore) return false;
        state.loadingMore = true;
        renderAll();
        try {
          state.graphLimit = Math.min(GRAPH_SOFT_LIMIT, state.graphLimit + GRAPH_PAGE_STEP);
          return await loadSnapshot({ forceRefresh: false });
        } finally {
          state.loadingMore = false;
          renderAll();
        }
      },
      onSwitchLanguage: () => {
        const nextLocale = state.effectiveLocale === 'zh-CN' ? 'en' : 'zh-CN';
        state.userOverrodeLocale = true;
        applyLocaleState(nextLocale);
        saveLocalePreference(nextLocale);
        renderAll();
      },
      onLoadCommitDetail: (params) => apiClient.fetchCommitDetail(params),
      onLoadCommitStats: async (worktreePath, sha, repoId) =>
        apiClient.fetchCommitStats({ worktreePath, repoId, sha }),
    },
  );

  // --- 双区折叠与 4px 中缝拖拽 ---
  const applyPaneLayout = () => {
    const t = getT();
    state.splitRatio = clampSplitRatio(state.splitRatio);
    dualPaneEl.style.setProperty('--gw-split-ratio', String(state.splitRatio));

    const changesExpanded = !state.changesCollapsed;
    const graphExpanded = !state.graphCollapsed;

    changesSectionEl.classList.toggle('is-collapsed', state.changesCollapsed);
    changesSectionEl.classList.toggle('is-expanded-sole', changesExpanded && !graphExpanded);
    changesCollapseBtnEl.setAttribute('aria-expanded', String(changesExpanded));
    changesCollapseBtnEl.setAttribute(
      'aria-label',
      changesExpanded
        ? t('section.collapse', { section: t('section.changes') })
        : t('section.expand', { section: t('section.changes') }),
    );
    changesChevronEl.replaceChildren(createIcon(changesExpanded ? 'chevronDown' : 'chevronRight'));

    graphSectionEl.classList.toggle('is-collapsed', state.graphCollapsed);
    graphSectionEl.classList.toggle('is-expanded-sole', graphExpanded && !changesExpanded);
    graphCollapseBtnEl.setAttribute('aria-expanded', String(graphExpanded));
    graphCollapseBtnEl.setAttribute(
      'aria-label',
      graphExpanded
        ? t('section.collapse', { section: t('section.graph') })
        : t('section.expand', { section: t('section.graph') }),
    );
    graphChevronEl.replaceChildren(createIcon(graphExpanded ? 'chevronDown' : 'chevronRight'));

    const showSash = changesExpanded && graphExpanded;
    sashEl.classList.toggle('hidden', !showSash);
    sashEl.setAttribute('aria-label', t('section.resizeSash'));
    sashEl.setAttribute('aria-valuenow', String(Math.round(state.splitRatio * 100)));
  };

  changesCollapseBtnEl.addEventListener('click', () => {
    state.changesCollapsed = !state.changesCollapsed;
    graphView.closeOverlays();
    applyPaneLayout();
  });

  graphCollapseBtnEl.addEventListener('click', () => {
    state.graphCollapsed = !state.graphCollapsed;
    graphView.closeOverlays();
    applyPaneLayout();
  });

  let activeDragPointerId = null;

  const stopSashDrag = () => {
    if (activeDragPointerId === null) return;
    activeDragPointerId = null;
    sashEl.classList.remove('is-dragging');
    document.body.classList.remove('is-resizing-panes');
    state.userOverrodeSplit = true;
    scheduleSavePreferences({ splitRatio: state.splitRatio }, 160);
  };

  sashEl.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || state.changesCollapsed || state.graphCollapsed) return;
    event.preventDefault();
    activeDragPointerId = event.pointerId;
    sashEl.setPointerCapture?.(event.pointerId);
    sashEl.classList.add('is-dragging');
    document.body.classList.add('is-resizing-panes');
    graphView.closeOverlays();
  });

  sashEl.addEventListener('pointermove', (event) => {
    if (activeDragPointerId !== event.pointerId) return;
    const rect = dualPaneEl.getBoundingClientRect();
    if (rect.height <= 0) return;
    state.splitRatio = clampSplitRatio((event.clientY - rect.top) / rect.height);
    applyPaneLayout();
  });

  sashEl.addEventListener('pointerup', (event) => {
    if (activeDragPointerId === event.pointerId) {
      stopSashDrag();
    }
  });

  sashEl.addEventListener('pointercancel', (event) => {
    if (activeDragPointerId === event.pointerId) {
      stopSashDrag();
    }
  });

  sashEl.addEventListener('keydown', (event) => {
    if (state.changesCollapsed || state.graphCollapsed) return;
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const delta = event.key === 'ArrowUp' ? -0.05 : 0.05;
      state.splitRatio = clampSplitRatio(state.splitRatio + delta);
      state.userOverrodeSplit = true;
      applyPaneLayout();
      scheduleSavePreferences({ splitRatio: state.splitRatio }, 160);
    }
  });

  // --- 存储库列表与全局横幅渲染 ---
  // 点击存储库行后高亮先移到新仓库，新仓库的快照到达或切换失败之前与当前显示的仓库不同
  const isSwitchPending = () => Boolean(state.snapshot?.activeRepo) && state.selectedRepoId !== state.snapshot.activeRepo.id;

  // 图表分页与提交详情缓存等新仓库的快照到达后再重置（loadSnapshot 比较前后仓库），切换失败时原仓库保持原样
  const switchRepo = (repoId) => {
    if (!repoId || repoId === state.selectedRepoId) return;
    state.selectedRepoId = repoId;
    // 高亮立即移到点击的行，不等快照返回。只重绘存储库列表：更改列表上千条时整表重建要数百毫秒
    renderRepos();
    void loadSnapshot({ forceRefresh: false, toastAnchor: reposBodyEl });
  };

  const reposView = createReposView(
    {
      sectionEl: reposSectionEl,
      collapseBtnEl: document.getElementById('repos-collapse-btn'),
      chevronEl: document.getElementById('repos-collapse-chevron'),
      titleEl: document.getElementById('repos-section-title'),
      bodyEl: reposBodyEl,
    },
    {
      createIcon,
      captureFocus,
      restoreFocus,
      onSelect: switchRepo,
      // 行在操作开始时就会重绘，失败提示锚定在不重建的列表容器上
      onSync: (repo) => void runSync(repo, reposBodyEl),
      onPublish: (repo) => runPushOrPublish(repo, reposBodyEl),
    },
  );

  const renderRepos = () => {
    reposView.render({
      repositories: state.snapshot.repositories,
      activeRepo: state.snapshot.activeRepo,
      selectedRepoId: state.selectedRepoId,
      pendingOp: state.pendingOp,
      t: getT(),
    });
  };

  const renderGlobalBanners = (snapshot, t) => {
    if (!snapshot?.watchState?.degraded) {
      globalBannersEl.classList.add('hidden');
      globalBannersEl.replaceChildren();
      return;
    }

    const savedFocus = captureFocus(globalBannersEl);

    const bannerEl = document.createElement('div');
    bannerEl.className = 'gw-banner is-warning';
    bannerEl.dataset.testid = 'watch-degraded-banner';
    bannerEl.setAttribute('role', 'status');

    const iconWrap = document.createElement('span');
    iconWrap.className = 'gw-banner-icon';
    iconWrap.setAttribute('aria-hidden', 'true');
    iconWrap.append(createIcon('warning'));

    const textEl = document.createElement('span');
    textEl.className = 'gw-banner-text';
    if (snapshot.watchState.reason === 'too_many_changes') {
      // 截断后列表恰好保留上限条数，直接用展示条数作为上限，不单独传常量
      const changes = snapshot.changes;
      const shownCount = (changes?.conflicted?.length ?? 0) + (changes?.staged?.length ?? 0) + (changes?.unstaged?.length ?? 0);
      textEl.textContent = t('watch.tooManyChangesBanner', { count: shownCount.toLocaleString(t.locale) });
    } else {
      textEl.textContent = t('watch.errorBanner');
    }

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'gw-banner-action gw-clip-focus';
    refreshBtn.dataset.testid = 'watch-degraded-refresh-btn';
    refreshBtn.dataset.focusId = 'watch-degraded-refresh';
    refreshBtn.title = t('graph.action.refreshTitle');
    refreshBtn.setAttribute('aria-label', t('graph.action.refreshTitle'));
    refreshBtn.disabled = Boolean(state.pendingOp);
    refreshBtn.append(createIcon('refresh'));
    const refreshLabel = document.createElement('span');
    refreshLabel.textContent = t('graph.action.refresh');
    refreshBtn.append(refreshLabel);
    refreshBtn.addEventListener('click', () => {
      void handleManualRefresh(globalBannersEl);
    });

    bannerEl.append(iconWrap, textEl, refreshBtn);
    globalBannersEl.replaceChildren(bannerEl);
    globalBannersEl.classList.remove('hidden');
    restoreFocus(globalBannersEl, savedFocus);
  };

  const renderAll = () => {
    const t = getT();
    const snapshot = state.snapshot;
    const repositories = Array.isArray(snapshot?.repositories) ? snapshot.repositories : [];

    renderGlobalBanners(snapshot, t);
    applyPaneLayout();
    reposSectionEl.classList.toggle('hidden', !state.hasLoadedInitial || repositories.length === 0);

    if (!state.hasLoadedInitial) {
      if (loadingStateTextEl) {
        loadingStateTextEl.textContent = t('loading.repository');
      }
      loadingStateEl?.classList.remove('hidden');
      emptyStateEl.classList.add('hidden');
      dualPaneEl.classList.add('hidden');
      return;
    }

    loadingStateEl?.classList.add('hidden');

    if (repositories.length === 0 || !snapshot?.activeRepo) {
      dualPaneEl.classList.add('hidden');
      emptyStateEl.classList.remove('hidden');
      emptyStateTitleEl.textContent = t('empty.noRepo.title');
      emptyStateDescEl.textContent = t('empty.noRepo.description');
      return;
    }

    emptyStateEl.classList.add('hidden');
    dualPaneEl.classList.remove('hidden');

    renderRepos();

    changesView.render({
      activeRepo: snapshot.activeRepo,
      changes: snapshot.changes,
      pendingOp: state.pendingOp,
      t,
    });

    graphView.render({
      activeRepo: snapshot.activeRepo,
      graph: snapshot.graph,
      graphScope: state.graphScope ?? snapshot.graph?.scope ?? 'auto',
      pendingOp: state.pendingOp,
      loadingMore: state.loadingMore,
      locale: state.effectiveLocale,
      t,
    });
  };

  // --- 快照加载与挂起式长轮询 ---
  const scheduleEventsWaitRestart = () => {
    if (document.hidden || !state.snapshot?.workspaceKey || eventsLoopActive || eventsRestartTimer !== null) {
      return;
    }
    const delayMs = eventsBackoffMs;
    eventsBackoffMs = Math.min(5000, eventsBackoffMs * 2);
    eventsRestartTimer = window.setTimeout(() => {
      eventsRestartTimer = null;
      if (!document.hidden && state.snapshot?.workspaceKey && !snapshotAbortController) {
        restartEventsWaitLoop();
      }
    }, delayMs);
  };

  const restartEventsWaitLoop = () => {
    abortEventsWait();
    if (document.hidden || !state.snapshot?.workspaceKey) {
      return;
    }

    const token = eventsLoopToken;
    eventsLoopActive = true;
    const poll = async () => {
      try {
        while (token === eventsLoopToken && !document.hidden && state.snapshot?.workspaceKey) {
          const controller = new AbortController();
          eventsAbortController = controller;
          try {
            const eventRes = await apiClient.waitEvents(
              {
                workspaceKey: state.snapshot.workspaceKey,
                sinceRevision: state.revision,
                timeoutMs: EVENTS_WAIT_TIMEOUT_MS,
              },
              controller.signal,
            );
            eventsBackoffMs = 1200;
            if (token !== eventsLoopToken || document.hidden) return;

            const refresh = eventRes?.refresh ?? 'none';
            if (refresh === 'none') continue;
            // 仅跨会话语言变化时直接更新界面语言并推进版本号，不重跑任何 Git 查询
            if (refresh === 'locale') {
              state.revision = Number(eventRes?.revision ?? state.revision);
              applySyncedLocale(eventRes?.locale);
              continue;
            }
            // 只有工作区文件变化时只刷新上区，留在当前循环继续等待；失败时回退到完整快照
            if (refresh === 'status' && state.snapshot?.activeRepo?.worktreePath && await refreshStatus()) {
              continue;
            }
            if (token !== eventsLoopToken || document.hidden) return;
            // loadSnapshot 会立即接管长轮询生命周期（成功重启、失败退避重连），当前循环直接退出
            await loadSnapshot({ forceRefresh: false });
            return;
          } catch (err) {
            // 仅本端主动取消或页面不可见时退出；宿主 fetch 超时/连接重置等外部 AbortError 必须退避重连
            if (controller.signal.aborted || token !== eventsLoopToken || document.hidden) {
              return;
            }
            await new Promise((resolve) => window.setTimeout(resolve, eventsBackoffMs));
            eventsBackoffMs = Math.min(5000, eventsBackoffMs * 2);
          } finally {
            if (eventsAbortController === controller) {
              eventsAbortController = null;
            }
          }
        }
      } finally {
        if (token === eventsLoopToken) {
          eventsLoopActive = false;
        }
      }
    };

    void poll();
  };

  /**
   * 只重跑 git status，刷新上区变更列表、分支上下游与监听状态，保留提交图谱与远端列表。
   * 与 `loadSnapshot` 共用请求序号，任一方发起新请求都会让另一方的旧响应作废。
   *
   * @returns {Promise<boolean>} 是否已应用新结果；失败、被取消、会话已切换或切换仓库尚未完成时返回 false，由调用方决定是否回退到完整快照
   */
  const refreshStatus = async () => {
    // 切换中的快照不能被只刷新旧仓库的请求打断，交给调用方改发带着切换的完整快照
    if (isSwitchPending()) return false;
    snapshotRequestSeq += 1;
    const reqSeq = snapshotRequestSeq;
    snapshotAbortController?.abort();
    const controller = new AbortController();
    snapshotAbortController = controller;
    const workspaceKey = state.snapshot?.workspaceKey;

    let result;
    try {
      result = await apiClient.fetchStatus({ workspaceKey, sinceRevision: state.revision }, controller.signal);
    } catch {
      return false;
    } finally {
      if (snapshotAbortController === controller) {
        snapshotAbortController = null;
      }
    }

    if (reqSeq !== snapshotRequestSeq || state.snapshot?.workspaceKey !== result.workspaceKey) return false;

    state.revision = Number(result.revision ?? state.revision);
    const localeChanged = applySyncedLocale(result.locale, { shouldRender: false });
    // 反复保存已修改的文件时 status 结果不变；变更上千条时整表重建要数百毫秒，结果与语言都相同就不重绘
    const current = state.snapshot;
    if (!localeChanged && JSON.stringify([result.activeRepo, result.changes, result.watchState])
      === JSON.stringify([current.activeRepo, current.changes, current.watchState])) {
      drainPendingLayoutSync();
      return true;
    }

    state.snapshot = {
      ...state.snapshot,
      activeRepo: result.activeRepo,
      changes: result.changes,
      watchState: result.watchState,
    };
    renderAll();
    drainPendingLayoutSync();
    return true;
  };

  const loadSnapshot = async ({ forceRefresh = false, toastAnchor = null, autoFetch = false } = {}) => {
    snapshotRequestSeq += 1;
    const reqSeq = snapshotRequestSeq;
    abortEventsWait();

    if (snapshotAbortController) {
      snapshotAbortController.abort();
    }
    const controller = new AbortController();
    snapshotAbortController = controller;

    // 切换仓库的快照可能被后台刷新、切回窗口等新请求接替，接替的请求仍带着切换，所以每个这样的请求各自显示进度条
    const switchPending = isSwitchPending();
    const endSwitchProgress = switchPending ? [changesProgress.begin(), graphProgress.begin()] : [];
    const payload = {
      workspaceUris: state.workspaceUris,
      // 原仓库加载过的分页数不带到新仓库
      graphLimit: switchPending ? INITIAL_GRAPH_LIMIT : state.graphLimit,
      forceRefresh,
    };
    if (!state.hasLoadedInitial && !forceRefresh) {
      // 首屏冷启动（含宿主切换 conversationId 重建 iframe）允许复用短期快照缓存以消除重载停顿
      payload.allowCached = true;
    }
    if (state.selectedRepoId) {
      payload.selectedRepoId = state.selectedRepoId;
    }
    if (state.graphScope) {
      payload.graphScope = state.graphScope;
    }

    let nextSnapshot;
    try {
      nextSnapshot = await apiClient.fetchSnapshot(payload, controller.signal);
    } catch (err) {
      if (reqSeq === snapshotRequestSeq) {
        // 切换仓库时高亮先于快照移走，请求失败要回到仍在显示的仓库
        state.selectedRepoId = state.snapshot?.activeRepo?.id ?? null;
        const failed = !controller.signal.aborted && err?.name !== 'AbortError';
        if (failed) state.hasLoadedInitial = true;
        renderAll();
        if (failed) handleApiError(err, toastAnchor);
        // 快照失败后仍需退避恢复长轮询，防止页面回切或瞬时异常后自动同步永久停摆
        scheduleEventsWaitRestart();
      }
      return false;
    } finally {
      if (snapshotAbortController === controller) {
        snapshotAbortController = null;
      }
      for (const end of endSwitchProgress) end();
    }

    if (reqSeq !== snapshotRequestSeq) return false;

    const prevRepo = state.snapshot?.activeRepo;
    const nextRepo = nextSnapshot?.activeRepo;
    const nextRepoId = nextRepo?.id ?? null;
    // 同一仓库的各个 Worktree 共用 id，但提交详情里的文件链接与更改列表都按 Worktree 区分；裸仓库没有 worktreePath，所以连同 id 一起比较
    const repoOrWorktreeChanged = prevRepo?.id !== nextRepo?.id || prevRepo?.worktreePath !== nextRepo?.worktreePath;
    const shouldAutoFetch = !forceRefresh && (autoFetch || (Boolean(nextRepo) && repoOrWorktreeChanged));
    if (repoOrWorktreeChanged) {
      graphView.handleWorktreeSwitch();
      changesView.handleWorktreeSwitch();
      state.graphLimit = INITIAL_GRAPH_LIMIT;
    }

    state.snapshot = nextSnapshot;
    state.revision = Number(nextSnapshot?.revision ?? 0);
    state.selectedRepoId = nextRepoId;
    state.hasLoadedInitial = true;
    eventsBackoffMs = 1200;

    if (!state.hasSyncedInitialPrefs) {
      state.hasSyncedInitialPrefs = true;
      const prefs = nextSnapshot?.preferences;
      if (!state.userOverrodeLocale && prefs?.locale) {
        applyLocaleState(prefs.locale);
      }
      if (!state.userOverrodeSplit && Number.isFinite(prefs?.splitRatio)) {
        state.splitRatio = clampSplitRatio(prefs.splitRatio);
      }
      if (!state.userOverrodeScope) {
        const persistedScope = prefs?.graphScope;
        const returnedScope = nextSnapshot?.graph?.scope;
        state.graphScope = returnedScope || persistedScope || 'auto';
        if (persistedScope && returnedScope && persistedScope !== returnedScope) {
          state.graphScope = persistedScope;
          renderAll();
          void loadSnapshot({ forceRefresh: false, autoFetch: shouldAutoFetch });
          return true;
        }
      }
    } else {
      // 首次初始化后仅同步跨会话语言变更，保留各会话独立的 graphScope 与 splitRatio
      applySyncedLocale(nextSnapshot?.preferences?.locale, { shouldRender: false });
      if (!state.graphScope && nextSnapshot?.graph?.scope) {
        state.graphScope = nextSnapshot.graph.scope;
      }
    }

    renderAll();
    restartEventsWaitLoop();
    if (shouldAutoFetch && nextRepo) {
      void autoFetchController.trigger(nextRepo);
    }
    if (pendingLayoutSync && !document.hidden && isPanelLaidOut() && !snapshotAbortController && !state.pendingOp) {
      // 本次 loadSnapshot 本身已经同步了最新状态，仅补一次可能滞后的 autoFetch
      pendingLayoutSync = false;
      if (!shouldAutoFetch && nextRepo) {
        void autoFetchController.trigger(nextRepo);
      }
    }
    return true;
  };

  const autoFetchController = createAutoFetchController({
    fetchRemotes: (params) => apiClient.fetchRemotes(params),
    isBusy: () => Boolean(state.pendingOp) || isSwitchPending(),
    isHidden: () => document.hidden,
    isDisabled: () => readQueryParam('fixture') === 'mock',
    getActiveRepo: () => state.snapshot?.activeRepo ?? null,
    onRemoteUpdated: (result) => {
      const nextRevision = Number(result?.revision ?? 0);
      // 正常情况下事件长轮询会自动触发完整快照；仅当长轮询尚未恢复且存在更新版本号时在此兜底
      if (
        Number.isFinite(nextRevision) &&
        nextRevision > state.revision &&
        !eventsLoopActive &&
        !snapshotAbortController
      ) {
        void loadSnapshot({ forceRefresh: false });
      }
    },
  });

  // --- 宿主工作区跟随与页面可见性联动 ---
  const hasHostWorkspaceBridge = typeof window.sidecar?.onWorkspaceChange === 'function';
  const workspaceController = createWorkspaceBootstrapController({
    hasHostBridge: hasHostWorkspaceBridge,
    getWorkspaceUris: typeof window.sidecar?.getWorkspaceUris === 'function'
      ? () => window.sidecar.getWorkspaceUris()
      : null,
    onLoadWorkspace: (uris) => {
      state.workspaceUris = uris;
      state.graphLimit = INITIAL_GRAPH_LIMIT;
      void loadSnapshot({ forceRefresh: false });
    },
  });

  const isPanelLaidOut = () => window.innerWidth > 0 && window.innerHeight > 0;
  let lastLaidOut = isPanelLaidOut();

  const drainPendingLayoutSync = () => {
    if (
      !pendingLayoutSync ||
      document.hidden ||
      !isPanelLaidOut() ||
      !state.hasLoadedInitial ||
      snapshotAbortController ||
      state.pendingOp
    ) {
      return;
    }
    pendingLayoutSync = false;
    void loadSnapshot({ forceRefresh: false, autoFetch: true });
  };

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      abortEventsWait();
    } else if (state.hasLoadedInitial) {
      pendingLayoutSync = false;
      void loadSnapshot({ forceRefresh: false, autoFetch: true });
    }
  });

  // 应用内切换会话时主窗口未隐藏（document.hidden 仍为 false），面板从 0x0 恢复可见时主动兜底同步快照与语言
  const handleLayoutVisibility = () => {
    const nowLaidOut = isPanelLaidOut();
    if (!lastLaidOut && nowLaidOut) {
      if (state.hasLoadedInitial) {
        pendingLayoutSync = true;
        drainPendingLayoutSync();
      }
    }
    lastLaidOut = nowLaidOut;
  };
  window.addEventListener('resize', handleLayoutVisibility);
  let resizeObserver = null;
  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(handleLayoutVisibility);
    resizeObserver.observe(document.documentElement);
  }

  window.addEventListener('focus', () => {
    if (document.hidden || !state.hasLoadedInitial) {
      return;
    }
    if (
      state.snapshot?.workspaceKey &&
      !eventsLoopActive &&
      !snapshotAbortController &&
      eventsRestartTimer === null
    ) {
      restartEventsWaitLoop();
    }
    if (!snapshotAbortController && state.snapshot?.activeRepo && !isSwitchPending()) {
      void autoFetchController.trigger(state.snapshot.activeRepo);
    }
  });

  window.addEventListener('beforeunload', () => {
    workspaceController.dispose();
    resizeObserver?.disconnect();
    abortEventsWait();
    snapshotAbortController?.abort();
  });

  if (hasHostWorkspaceBridge) {
    window.sidecar.onWorkspaceChange(workspaceController.handleWorkspaceChange);
  }

  if (loadingStateTextEl) {
    loadingStateTextEl.textContent = getT()('loading.repository');
  }
  applyPaneLayout();
  void workspaceController.boot();
};

const safeBootstrapPanel = () => {
  try {
    bootstrapPanel();
  } catch (error) {
    const loadingEl = document.getElementById('loading-state');
    const emptyEl = document.getElementById('empty-state');
    const titleEl = document.getElementById('empty-state-title');
    const descEl = document.getElementById('empty-state-desc');
    loadingEl?.classList.add('hidden');
    if (emptyEl && titleEl && descEl) {
      const t = createTranslator(resolveLocale('auto'));
      titleEl.textContent = t('error.bootFailed');
      descEl.textContent = error instanceof Error ? error.message : String(error);
      emptyEl.classList.remove('hidden');
    }
    console.error('[antigravity-git-worktree] Failed to bootstrap panel:', error);
  }
};

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', safeBootstrapPanel, { once: true });
  } else {
    safeBootstrapPanel();
  }
}
