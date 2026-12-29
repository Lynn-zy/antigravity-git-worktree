import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { toFileUri } from '../../sidecars/panel/backend/discovery.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
const MAIN_MJS_PATH = path.join(REPO_ROOT, 'sidecars', 'panel', 'main.mjs');
// 前端首屏加载 150 条、每页追加 200 条：420 条需要两次自动加载才能到底
const SINGLE_REPO_COMMIT_COUNT = 420;
const GRAPH_FIRST_PAGE = 150;
const GRAPH_PAGE_STEP = 200;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * 查找本机可用的 Microsoft Edge 或 Chrome 浏览器可执行文件路径。
 * 找不到任何可用浏览器时直接抛出错误，绝不静默跳过测试。
 *
 * @returns {string} 浏览器可执行文件绝对路径或命令名
 */
const findBrowserExecutable = () => {
  const envOverride = process.env.AG_BROWSER_PATH?.trim();
  if (envOverride) {
    if (fs.existsSync(envOverride)) {
      return envOverride;
    }
    throw new Error(`AG_BROWSER_PATH points to a non-existent binary: ${envOverride}`);
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? '';
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    candidates.push(
      path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    );
    for (const cmd of ['msedge', 'chrome']) {
      try {
        const found = execFileSync('where.exe', [cmd], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        });
        for (const line of found.split(/\r?\n/)) {
          if (line.trim()) {
            candidates.push(line.trim());
          }
        }
      } catch {
        // 忽略 PATH 未命中的命令
      }
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    candidates.push(
      '/usr/bin/microsoft-edge',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    );
    for (const cmd of ['microsoft-edge', 'google-chrome', 'chromium', 'chromium-browser']) {
      try {
        const found = execFileSync('which', [cmd], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        if (found.trim()) {
          candidates.push(found.trim());
        }
      } catch {
        // 忽略 PATH 未命中的命令
      }
    }
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    'Headless browser E2E tests require Microsoft Edge (msedge.exe) or Google Chrome, but no browser binary was found. Set AG_BROWSER_PATH to specify one.',
  );
};

/**
 * 同步或异步执行真实 Git CLI 命令（禁用交互式提示与壳解释器）。
 *
 * @param {string[]} args Git 子命令与参数列表
 * @param {string} cwd 执行目录
 * @param {{ env?: Record<string, string>, input?: string }} [options] env 为追加的环境变量；input 为写入标准输入的内容（如 fast-import 数据流）
 * @returns {Promise<string>} 标准输出去首尾空白字符串
 */
const execGit = (args, cwd, { env = {}, input } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        ...env,
      },
      windowsHide: true,
      shell: false,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    if (input !== undefined) {
      // git 提前退出时写入会报 EPIPE；交给 close 事件按退出码带上 stderr 报错，避免未捕获异常打断测试进程
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      const outText = Buffer.concat(stdout).toString('utf8');
      const errText = Buffer.concat(stderr).toString('utf8');
      if (code !== 0) {
        reject(new Error(`git ${args.join(' ')} failed (${code}) in ${cwd}: ${errText}`));
        return;
      }
      resolve(outText.trim());
    });
  });

const initConfiguredRepo = async (repoDir, branch = 'main', author = { name: 'Lynn', email: 'lynn@example.com' }) => {
  fs.mkdirSync(repoDir, { recursive: true });
  await execGit(['init', '-b', branch], repoDir);
  await execGit(['config', 'user.name', author.name], repoDir);
  await execGit(['config', 'user.email', author.email], repoDir);
  await execGit(['config', 'core.autocrlf', 'false'], repoDir);
  await execGit(['config', 'core.quotepath', 'false'], repoDir);
};

const writeRepoFile = (repoDir, relPath, content) => {
  const fullPath = path.join(repoDir, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
  return fullPath;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 启动 Standalone `sidecars/panel/main.mjs` 子进程，使用随机端口与隔离偏好目录。
 *
 * @param {{
 *   workspacePaths: string[],
 *   preferencesDir: string,
 *   env?: Record<string, string>
 * }} options 启动选项
 * @returns {Promise<{ url: string, port: number, child: import('node:child_process').ChildProcess, close: () => Promise<void> }>} 服务控制器
 */
const spawnPanelServer = async ({ workspacePaths, preferencesDir, env = {} }) => {
  fs.mkdirSync(preferencesDir, { recursive: true });
  const child = spawn(process.execPath, [MAIN_MJS_PATH], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      AG_GIT_PORT: '0',
      AG_GIT_PATHS: workspacePaths.join(path.delimiter),
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: preferencesDir,
      ...env,
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const url = await new Promise((resolve, reject) => {
    let logs = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Standalone server startup. Logs:\n${logs}`));
    }, 10_000);

    const handleChunk = (chunk) => {
      logs += chunk.toString('utf8');
      const match = logs.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    };

    child.stdout.on('data', handleChunk);
    child.stderr.on('data', handleChunk);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Standalone server exited early with code ${code}. Logs:\n${logs}`));
    });
  });

  const port = Number.parseInt(new URL(url).port, 10);

  const close = async () => {
    if (child.exitCode !== null || child.killed) {
      return;
    }
    const exitPromise = new Promise((resolve) => {
      child.once('exit', resolve);
    });
    child.kill('SIGTERM');
    const settled = await Promise.race([
      exitPromise.then(() => true),
      sleep(3000).then(() => false),
    ]);
    if (!settled && child.exitCode === null) {
      child.kill('SIGKILL');
      await Promise.race([exitPromise, sleep(1500)]);
    }
  };

  return { url, port, child, close };
};

/**
 * 基于 Node v22 原生 WebSocket 驱动无头 Edge/Chrome CDP 会话（零外部依赖）。
 *
 * @param {{ width?: number, height?: number }} [options] 初始窗口尺寸
 * @returns {Promise<{
 *   newPage: (opts?: { width?: number, height?: number }) => Promise<object>,
 *   close: () => Promise<void>
 * }>} 无头浏览器控制器
 */
const launchHeadlessBrowser = async ({ width = 440, height = 760 } = {}) => {
  const executablePath = findBrowserExecutable();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-gw-cdp-profile-'));

  const browserProc = spawn(
    executablePath,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-default-apps',
      '--lang=zh-CN',
      `--window-size=${width},${height}`,
      'about:blank',
    ],
    {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  const browserWsUrl = await new Promise((resolve, reject) => {
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for browser CDP WebSocket. stderr:\n${stderrBuf}`));
    }, 15_000);

    browserProc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    browserProc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Browser process exited early (${code}). stderr:\n${stderrBuf}`));
    });
  });

  const ws = new WebSocket(browserWsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', (err) => reject(err?.error ?? new Error('CDP WebSocket connection error')), { once: true });
  });

  let nextCommandId = 1;
  const pendingCommands = new Map();
  const eventListeners = new Set();

  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data));
    if (typeof msg.id === 'number') {
      const pending = pendingCommands.get(msg.id);
      if (pending) {
        pendingCommands.delete(msg.id);
        if (msg.error) {
          pending.reject(new Error(`CDP ${pending.method} failed: ${msg.error.message}`));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }
    for (const listener of eventListeners) {
      listener(msg);
    }
  });

  const send = (method, params = {}, sessionId = undefined) => {
    const id = nextCommandId++;
    const payload = { id, method, params };
    if (sessionId) {
      payload.sessionId = sessionId;
    }
    return new Promise((resolve, reject) => {
      pendingCommands.set(id, { resolve, reject, method });
      ws.send(JSON.stringify(payload));
    });
  };

  const newPage = async ({ width: pageWidth = width, height: pageHeight = height } = {}) => {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: mainSessionId } = await send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });

    const consoleErrors = [];
    const pageErrors = [];
    const trackedSessions = new Set([mainSessionId]);
    const attachedFrames = [];

    const onEvent = async (msg) => {
      if (msg.method === 'Target.attachedToTarget' && msg.sessionId === mainSessionId) {
        const childSessionId = msg.params?.sessionId;
        const targetInfo = msg.params?.targetInfo;
        if (childSessionId) {
          trackedSessions.add(childSessionId);
          attachedFrames.push({ sessionId: childSessionId, targetInfo });
          void Promise.all([
            send('Runtime.enable', {}, childSessionId),
            send('Log.enable', {}, childSessionId),
          ]).catch(() => {});
        }
        return;
      }

      if (msg.sessionId && !trackedSessions.has(msg.sessionId)) {
        return;
      }

      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const text = (msg.params.args ?? [])
          .map((arg) => arg.value ?? arg.description ?? '[object]')
          .join(' ');
        consoleErrors.push(text);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const details = msg.params?.exceptionDetails;
        const message = details?.exception?.description || details?.text || 'Uncaught page exception';
        pageErrors.push(message);
      } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
        const entry = msg.params.entry;
        const isFaviconNoise = entry.source === 'network' && typeof entry.url === 'string' && entry.url.endsWith('/favicon.ico');
        if (!isFaviconNoise) {
          consoleErrors.push(`[Log:${entry.source}] ${entry.text} (${entry.url || ''})`);
        }
      }
    };

    eventListeners.add(onEvent);

    await send('Page.enable', {}, mainSessionId);
    await send('Runtime.enable', {}, mainSessionId);
    await send('Log.enable', {}, mainSessionId);
    await send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    }, mainSessionId);
    await send('Emulation.setDeviceMetricsOverride', {
      width: pageWidth,
      height: pageHeight,
      deviceScaleFactor: 1,
      mobile: false,
    }, mainSessionId);

    const evaluate = async (expression, { sessionId = mainSessionId, awaitPromise = true } = {}) => {
      const response = await send(
        'Runtime.evaluate',
        {
          expression,
          returnByValue: true,
          awaitPromise,
        },
        sessionId,
      );
      if (response.exceptionDetails) {
        const msg = response.exceptionDetails.exception?.description
          || response.exceptionDetails.text
          || 'Runtime.evaluate exception';
        throw new Error(msg);
      }
      return response.result?.value;
    };

    const waitFor = async (predicateExpr, {
      timeoutMs = 10_000,
      intervalMs = 60,
      sessionId = mainSessionId,
      description = predicateExpr,
    } = {}) => {
      const deadline = Date.now() + timeoutMs;
      let lastError = null;
      while (Date.now() < deadline) {
        try {
          const ok = await evaluate(predicateExpr, { sessionId });
          if (ok) {
            return ok;
          }
        } catch (err) {
          lastError = err;
        }
        await sleep(intervalMs);
      }
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for: ${description}${lastError ? ` (last error: ${lastError.message})` : ''}`,
      );
    };

    const navigate = async (url) => {
      const loaded = new Promise((resolve) => {
        const listener = (msg) => {
          if (msg.sessionId === mainSessionId && msg.method === 'Page.loadEventFired') {
            eventListeners.delete(listener);
            resolve();
          }
        };
        eventListeners.add(listener);
      });
      await send('Page.navigate', { url }, mainSessionId);
      await Promise.race([loaded, sleep(6000)]);
    };

    const setViewport = async (nextWidth, nextHeight) => {
      await send('Emulation.setDeviceMetricsOverride', {
        width: nextWidth,
        height: nextHeight,
        deviceScaleFactor: 1,
        mobile: false,
      }, mainSessionId);
      await evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
    };

    const getCenterPoint = async (selector, { index = 0, sessionId = mainSessionId, timeoutMs = 3000 } = {}) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const point = await evaluate(
          `(() => {
            const matches = document.querySelectorAll(${JSON.stringify(selector)});
            const el = matches[${index}];
            if (!el) return null;
            const hoverContainer = el.closest('.gw-file-row, .gw-commit-row');
            if (hoverContainer && hoverContainer !== el && typeof hoverContainer.focus === 'function') {
              hoverContainer.focus({ preventScroll: true });
            }
            el.scrollIntoView({ block: 'center', inline: 'nearest' });
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return null;
            return {
              x: rect.left + rect.width / 2,
              y: rect.top + rect.height / 2,
              left: rect.left,
              top: rect.top,
              width: rect.width,
              height: rect.height,
            };
          })()`,
          { sessionId },
        );
        if (point) {
          return point;
        }
        await sleep(50);
      }
      throw new Error(`Element not found or has zero bounding box: ${selector}[${index}]`);
    };

    const moveMouse = async (x, y, buttons = 0) => {
      // 按住左键拖动时必须同时声明 button，否则 Chromium 不会把后续 pointermove 视为按下态派发
      await send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x,
        y,
        button: buttons === 1 ? 'left' : 'none',
        buttons,
        pointerType: 'mouse',
      }, mainSessionId);
    };

    const hoverSelector = async (selector, { index = 0, sessionId = mainSessionId } = {}) => {
      const pt = await getCenterPoint(selector, { index, sessionId });
      await moveMouse(pt.x, pt.y);
      return pt;
    };

    const clickSelector = async (selector, { index = 0, sessionId = mainSessionId } = {}) => {
      const pt = await getCenterPoint(selector, { index, sessionId });
      await moveMouse(pt.x, pt.y);
      await send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: pt.x,
        y: pt.y,
        button: 'left',
        clickCount: 1,
        buttons: 1,
        pointerType: 'mouse',
      }, mainSessionId);
      await send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: pt.x,
        y: pt.y,
        button: 'left',
        clickCount: 1,
        buttons: 0,
        pointerType: 'mouse',
      }, mainSessionId);
      return pt;
    };

    const dragBy = async (selector, deltaX, deltaY, { steps, sessionId = mainSessionId } = {}) => {
      const effectiveSteps = steps ?? Math.max(24, Math.ceil(Math.hypot(deltaX, deltaY) / 2));
      const pt = await getCenterPoint(selector, { sessionId });
      await moveMouse(pt.x, pt.y);
      await send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: pt.x,
        y: pt.y,
        button: 'left',
        clickCount: 1,
        buttons: 1,
        pointerType: 'mouse',
      }, mainSessionId);
      for (let i = 1; i <= effectiveSteps; i += 1) {
        await moveMouse(pt.x + (deltaX * i) / effectiveSteps, pt.y + (deltaY * i) / effectiveSteps, 1);
      }
      await send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: pt.x + deltaX,
        y: pt.y + deltaY,
        button: 'left',
        clickCount: 1,
        buttons: 0,
        pointerType: 'mouse',
      }, mainSessionId);
    };

    const pressKey = async (key, code, virtualKeyCode, modifiers = 0) => {
      await send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key,
        code,
        windowsVirtualKeyCode: virtualKeyCode,
        nativeVirtualKeyCode: virtualKeyCode,
        modifiers,
      }, mainSessionId);
      await send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key,
        code,
        windowsVirtualKeyCode: virtualKeyCode,
        nativeVirtualKeyCode: virtualKeyCode,
        modifiers,
      }, mainSessionId);
    };

    const insertText = async (text) => {
      await send('Input.insertText', { text }, mainSessionId);
    };

    const captureScreenshot = async (outPath) => {
      const { data } = await send('Page.captureScreenshot', { format: 'png' }, mainSessionId);
      const buffer = Buffer.from(data, 'base64');
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, buffer);
      assert.equal(buffer.subarray(0, 8).equals(PNG_MAGIC), true, `Invalid PNG captured at ${outPath}`);
      return outPath;
    };

    const waitForIframeSession = async (urlPrefix = 'about:srcdoc') => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const hit = attachedFrames.find((item) => item.targetInfo?.url === urlPrefix);
        if (hit) {
          return hit.sessionId;
        }
        await sleep(50);
      }
      throw new Error(`Timed out waiting for CDP auto-attach on iframe (${urlPrefix})`);
    };

    const closePage = async () => {
      eventListeners.delete(onEvent);
      await send('Target.closeTarget', { targetId }).catch(() => {});
    };

    return {
      mainSessionId,
      navigate,
      setViewport,
      evaluate,
      waitFor,
      hoverSelector,
      clickSelector,
      dragBy,
      pressKey,
      insertText,
      captureScreenshot,
      waitForIframeSession,
      getErrors: () => ({
        consoleErrors: [...consoleErrors],
        pageErrors: [...pageErrors],
      }),
      close: closePage,
    };
  };

  const close = async () => {
    try {
      await send('Browser.close');
    } catch {
      // 忽略关闭阶段连接中断
    }
    try {
      ws.close();
    } catch {
      // 忽略连接关闭异常
    }
    const exited = await Promise.race([
      new Promise((resolve) => {
        if (browserProc.exitCode !== null) resolve(true);
        else browserProc.once('exit', () => resolve(true));
      }),
      sleep(2500).then(() => false),
    ]);
    if (!exited && browserProc.exitCode === null) {
      if (process.platform === 'win32' && browserProc.pid) {
        try {
          execFileSync('taskkill', ['/PID', String(browserProc.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
        } catch {
          browserProc.kill('SIGKILL');
        }
      } else {
        browserProc.kill('SIGKILL');
      }
    }
    fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
  };

  return { newPage, close };
};

/**
 * 在临时目录构造带上游 Bare 远端、Merge 分叉（含中文作者与路径、已删历史文件）、多 ref 标签（+N）、
 * 独立分支、`MM` 双态、未暂存与未跟踪文件的真实双仓库（`repoA` + `repoB`）及纯单仓对照（`singleRepo`）。
 */
const setupRealGitFixtures = async (rootDir) => {
  const remoteA = path.join(rootDir, 'remoteA.git');
  const repoA = path.join(rootDir, 'repoA');
  const repoB = path.join(rootDir, 'repoB');
  const singleRepo = path.join(rootDir, 'single-repo');
  const nonGitDir = path.join(rootDir, 'plain-dir');
  fs.mkdirSync(nonGitDir, { recursive: true });

  fs.mkdirSync(remoteA, { recursive: true });
  await execGit(['init', '--bare', '-b', 'main'], remoteA);

  await initConfiguredRepo(repoA, 'main', { name: '林开发', email: 'lin@example.com' });
  await execGit(['remote', 'add', 'origin', remoteA], repoA);

  // 基础提交序列（用于构造足够高度，确保中部节点位于视口中央）
  writeRepoFile(repoA, 'README.md', '# Repo A\ninitial\n');
  writeRepoFile(repoA, 'src/core.js', 'export const version = 1;\n');
  writeRepoFile(repoA, 'src/mm-双态.txt', 'v1\n');
  writeRepoFile(repoA, 'legacy/已删除文件.txt', 'to be removed on feature branch\n');
  await execGit(['add', '-A'], repoA);
  await execGit(['commit', '-m', 'chore: initialize repoA'], repoA);
  const c0Sha = await execGit(['rev-parse', 'HEAD'], repoA);

  for (let i = 1; i <= 7; i += 1) {
    writeRepoFile(repoA, `notes/log-${i}.txt`, `entry ${i}\n`);
    await execGit(['add', '--', `notes/log-${i}.txt`], repoA);
    await execGit(['commit', '-m', `docs: add historical note ${i}`], repoA);
  }

  writeRepoFile(repoA, 'docs/guide.md', '# Guide v1\n');
  await execGit(['add', '--', 'docs/guide.md'], repoA);
  await execGit(['commit', '-m', 'docs: add guide base'], repoA);

  // 未合并侧分支：用于验证「自动 / 全部」作用域切换差异
  await execGit(['checkout', '-b', 'side/实验分支', c0Sha], repoA);
  writeRepoFile(repoA, 'experiment.txt', 'only visible in all scope\n');
  await execGit(['add', '--', 'experiment.txt'], repoA);
  await execGit(['commit', '-m', 'feat: 仅全部视图可见实验提交'], repoA);

  // 从 main 分叉出中文特性分支并删除 legacy/已删除文件.txt
  await execGit(['checkout', 'main'], repoA);
  await execGit(['checkout', '-b', 'feat/中文特性'], repoA);
  writeRepoFile(repoA, 'docs/guide.md', '# Guide v2\n');
  writeRepoFile(repoA, '目录/中文文件.txt', '中文内容\n');
  await execGit(['rm', '--', 'legacy/已删除文件.txt'], repoA);
  await execGit(['add', '--', 'docs/guide.md', '目录/中文文件.txt'], repoA);
  await execGit(
    ['commit', '-m', 'feat: 新增中文目录并清理历史文件'],
    repoA,
    {
      env: {
        GIT_AUTHOR_NAME: '张协作',
        GIT_AUTHOR_EMAIL: 'zhang@example.com',
        GIT_COMMITTER_NAME: '张协作',
        GIT_COMMITTER_EMAIL: 'zhang@example.com',
      },
    },
  );
  const featSha = await execGit(['rev-parse', 'HEAD'], repoA);

  // main 继续前进后执行 --no-ff Merge，产生双父提交并使 merge diff 包含已删历史文件
  await execGit(['checkout', 'main'], repoA);
  writeRepoFile(repoA, 'src/core.js', 'export const version = 2;\n');
  await execGit(['add', '--', 'src/core.js'], repoA);
  await execGit(['commit', '-m', 'refactor: bump core version'], repoA);

  await execGit(
    ['merge', '--no-ff', 'feat/中文特性', '-m', 'merge: 合并 feat/中文特性 到 main\n\nCo-authored-by: 张协作 <zhang@example.com>'],
    repoA,
  );
  const mergeSha = await execGit(['rev-parse', 'HEAD'], repoA);

  // 在 Merge 提交之上再加一条带正文说明的提交并挂载 > 3 个 ref 标签验证 +N 折叠，随后推到上游 Bare 远端
  writeRepoFile(repoA, 'CHANGELOG.md', '## v1.0.0\n');
  await execGit(['add', '--', 'CHANGELOG.md'], repoA);
  await execGit(
    ['commit', '-m', 'release: tag multi-ref baseline\n\nBaseline release notes for commit popover body rendering.\n\n- 更新 `CHANGELOG.md`'],
    repoA,
  );
  const taggedSha = await execGit(['rev-parse', 'HEAD'], repoA);

  await execGit(['tag', 'v1.0.0', taggedSha], repoA);
  await execGit(['tag', 'v1.0.1', taggedSha], repoA);
  await execGit(['tag', 'v1.0.2', taggedSha], repoA);
  await execGit(['tag', 'v1.0.3', taggedSha], repoA);
  await execGit(['push', '-u', 'origin', 'main', '--tags'], repoA);

  // 制造工作区变更：MM 双态 + unstaged 修改 + untracked 文件
  writeRepoFile(repoA, 'src/mm-双态.txt', 'v2-staged\n');
  await execGit(['add', '--', 'src/mm-双态.txt'], repoA);
  writeRepoFile(repoA, 'src/mm-双态.txt', 'v3-unstaged\n');
  writeRepoFile(repoA, 'README.md', '# Repo A\nunstaged modification\n');
  const untrackedPath = writeRepoFile(repoA, 'temp-未跟踪.txt', 'untracked temp file\n');
  // 整个未跟踪的目录在 git status 中只列一项 docs/public/
  writeRepoFile(repoA, 'docs/public/index.html', '<!doctype html>\n');

  // 初始化第二个仓库 repoB
  await initConfiguredRepo(repoB, 'develop', { name: 'Bob', email: 'bob@example.com' });
  writeRepoFile(repoB, 'app.mjs', 'console.log("repoB");\n');
  await execGit(['add', '-A'], repoB);
  await execGit(['commit', '-m', 'feat(repoB): 第二个仓库初始提交'], repoB);
  writeRepoFile(repoB, 'app.mjs', 'console.log("repoB dirty");\n');

  // 初始化纯单仓夹具 singleRepo：共 SINGLE_REPO_COMMIT_COUNT 条线性提交，超过首屏条数，用于验证滚动自动加载
  await initConfiguredRepo(singleRepo, 'main', { name: 'Solo', email: 'solo@example.com' });
  writeRepoFile(singleRepo, 'index.txt', 'solo\n');
  await execGit(['add', '-A'], singleRepo);
  await execGit(['commit', '-m', 'chore: single repo commit'], singleRepo);
  // fast-import 一次写入其余空提交，比逐条 git commit 快得多
  const historyBaseTime = Math.floor(Date.now() / 1000);
  const historyStream = Array.from({ length: SINGLE_REPO_COMMIT_COUNT - 1 }, (_, index) => {
    const message = `chore: history ${index + 1}`;
    return [
      'commit refs/heads/main',
      `committer Solo <solo@example.com> ${historyBaseTime + index + 1} +0000`,
      `data ${Buffer.byteLength(message)}`,
      message,
      ...(index === 0 ? ['from refs/heads/main^0'] : []),
      '',
    ].join('\n');
  }).join('');
  await execGit(['fast-import', '--quiet'], singleRepo, { input: historyStream });

  return {
    remoteA,
    repoA,
    repoB,
    singleRepo,
    nonGitDir,
    featSha,
    mergeSha,
    taggedSha,
    untrackedPath,
  };
};

test('M5 端到端浏览器回归（场景 A：真实多仓/Merge/Bare 推拉/双区折叠拖拽/悬浮详情卡/搜索/语言切换/护栏/保焦）', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm5-e2e-scene-a-'));
  const browser = await launchHeadlessBrowser({ width: 460, height: 760 });
  const fixtures = await setupRealGitFixtures(tempRoot);

  const multiServer = await spawnPanelServer({
    workspacePaths: [fixtures.repoA, fixtures.repoB],
    preferencesDir: path.join(tempRoot, 'prefs-multi'),
  });
  const singleServer = await spawnPanelServer({
    workspacePaths: [fixtures.singleRepo],
    preferencesDir: path.join(tempRoot, 'prefs-single'),
  });

  t.after(async () => {
    await multiServer.close();
    await singleServer.close();
    await browser.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  // 1) 纯单仓夹具：存储库区同样常驻显示，唯一的仓库处于选中态
  const singlePage = await browser.newPage({ width: 420, height: 680 });
  await singlePage.navigate(singleServer.url);
  const commitRowCount = 'document.querySelectorAll("[data-testid=commit-row]").length';
  await singlePage.waitFor(
    `!document.getElementById("dual-pane")?.classList.contains("hidden") && ${commitRowCount} === ${GRAPH_FIRST_PAGE}`,
    { description: 'single-repo initial render' },
  );
  const singleRepoList = await singlePage.evaluate(`(() => {
    const section = document.querySelector('[data-testid="section-repos"]');
    return {
      visible: Boolean(section && !section.classList.contains('hidden') && section.getBoundingClientRect().height > 0),
      rows: [...document.querySelectorAll('[data-testid="repo-row"]')]
        .map((row) => [row.querySelector('.gw-repo-row-name').textContent, row.getAttribute('aria-selected')]),
    };
  })()`);
  assert.deepEqual(singleRepoList, { visible: true, rows: [['single-repo', 'true']] }, '单仓时存储库区常驻显示');

  // 滚动分页：停在列表顶部时不加载；「加载更多」行进入可视区下方一屏以内即预先加载下一页，无需点击，直到全部加载完
  const rowsWhileAtTop = await singlePage.evaluate(
    `new Promise((resolve) => setTimeout(() => resolve(${commitRowCount}), 500))`,
  );
  assert.equal(rowsWhileAtTop, GRAPH_FIRST_PAGE, '「加载更多」行离可视区很远时不得自动加载');
  const preloadScroll = await singlePage.evaluate(`new Promise((resolve) => {
    const body = document.querySelector('[data-testid="section-graph-body"]');
    body.scrollTop = body.scrollHeight - body.clientHeight * 1.5;
    const footerTop = document.querySelector('[data-testid="graph-load-more-btn"]').getBoundingClientRect().top;
    resolve({ footerBelowView: footerTop > body.getBoundingClientRect().bottom });
  })`);
  assert.equal(preloadScroll.footerBelowView, true, '「加载更多」行还没滚进可视区');
  await singlePage.waitFor(`${commitRowCount} === ${GRAPH_FIRST_PAGE + GRAPH_PAGE_STEP}`, {
    description: 'next page preloaded before reaching the end',
  });
  const scrollGraphBody = (where) => singlePage.evaluate(`(() => {
    const body = document.querySelector('[data-testid="section-graph-body"]');
    body.scrollTop = ${where === 'bottom' ? 'body.scrollHeight' : '0'};
  })()`);

  // 切换范围后列表回到首页，同一首页状态下自动加载仍然有效
  const snapshotCount = 'performance.getEntriesByType("resource").filter((entry) => entry.name.includes("/api/snapshot")).length';
  await scrollGraphBody('top');
  const snapshotsBeforeToggle = await singlePage.evaluate(snapshotCount);
  await singlePage.clickSelector('[data-testid="graph-scope-btn"]');
  await singlePage.waitFor(`${snapshotCount} >= ${snapshotsBeforeToggle + 1} && ${commitRowCount} === ${GRAPH_FIRST_PAGE}`, {
    description: 'switch to all scope',
  });
  await singlePage.clickSelector('[data-testid="graph-scope-btn"]');
  await singlePage.waitFor(`${snapshotCount} >= ${snapshotsBeforeToggle + 2} && ${commitRowCount} === ${GRAPH_FIRST_PAGE}`, {
    description: 'switch back to auto scope',
  });
  await scrollGraphBody('bottom');
  await singlePage.waitFor(`${commitRowCount} === ${GRAPH_FIRST_PAGE + GRAPH_PAGE_STEP}`, {
    description: 'auto-load works again after returning to the first page',
  });

  // 搜索结果很短、「加载更多」行就在可视区内时不自动加载；已加载的 350 条里只有 history 410–419 匹配
  await singlePage.clickSelector('[data-testid="graph-more-btn"]');
  await singlePage.clickSelector('[data-testid="graph-menu-toggle-search"]');
  await singlePage.clickSelector('[data-testid="graph-search-input"]');
  await singlePage.insertText('history 41');
  await singlePage.waitFor(`${commitRowCount} === 10`, { description: 'search shows matches among loaded commits' });
  const rowsWhileSearching = await singlePage.evaluate(
    `new Promise((resolve) => setTimeout(() => resolve(${commitRowCount}), 1500))`,
  );
  assert.equal(rowsWhileSearching, 10, '搜索期间不得自动加载（全部加载后会多出 history 41 共 11 条）');
  await singlePage.clickSelector('[data-testid="graph-search-clear"]');
  await singlePage.waitFor(`${commitRowCount} === ${GRAPH_FIRST_PAGE + GRAPH_PAGE_STEP}`, {
    description: 'search cleared',
  });

  await scrollGraphBody('bottom');
  await singlePage.waitFor(
    `${commitRowCount} === ${SINGLE_REPO_COMMIT_COUNT} && !document.querySelector('[data-testid="graph-load-more-btn"]')`,
    { description: 'all commits loaded by scrolling' },
  );
  const singleErrors = singlePage.getErrors();
  assert.deepEqual(singleErrors.consoleErrors, []);
  assert.deepEqual(singleErrors.pageErrors, []);
  await singlePage.close();

  // 2) 多仓真实端到端测试（repoA + repoB）
  const page = await browser.newPage({ width: 460, height: 760 });
  await page.navigate(multiServer.url);
  await page.waitFor(
    '!document.getElementById("dual-pane")?.classList.contains("hidden") && document.querySelectorAll("[data-testid=commit-row]").length >= 10',
    { description: 'multi-repo initial render' },
  );

  // 确保起始为中文环境
  const initialLang = await page.evaluate('document.documentElement.lang');
  if (initialLang !== 'zh-CN') {
    await page.clickSelector('[data-testid="graph-more-btn"]');
    await page.clickSelector('[data-testid="graph-menu-switch-language"]');
    await page.waitFor('document.documentElement.lang === "zh-CN"', { description: 'switch to zh-CN' });
  }

  // 存储库区列出 repoA / repoB：分支名与同步状态同 VS Code 状态栏；同步状态只在当前仓库 repoA 那一行显示（与上游一致只显示同步图标）
  const repoRowsState = () => page.evaluate(`[...document.querySelectorAll('[data-testid="repo-row"]')].map((row) => ({
    name: row.querySelector('.gw-repo-row-name').textContent,
    selected: row.getAttribute('aria-selected') === 'true',
    status: [...row.querySelectorAll('.gw-repo-status-item')].map((item) => item.textContent),
  }))`);
  assert.deepEqual(await repoRowsState(), [
    { name: 'repoA', selected: true, status: ['main', ''] },
    { name: 'repoB', selected: false, status: ['develop'] },
  ]);

  // 让下一次指定接口的请求晚到，便于在操作进行中检查进度条与按钮状态
  const delayNextApiCall = (apiPath, ms) => page.evaluate(`(() => {
    const originalFetch = window.fetch;
    window.fetch = (input, init) => {
      if (new URL(String(input), location.href).pathname !== ${JSON.stringify(apiPath)}) return originalFetch.call(window, input, init);
      window.fetch = originalFetch;
      return new Promise((resolve) => setTimeout(resolve, ${ms})).then(() => originalFetch.call(window, input, init));
    };
  })()`);
  const progressActive = (sectionTestId) =>
    `Boolean(document.querySelector('[data-testid="${sectionTestId}"] [data-testid="progress-bar"].is-active'))`;
  const showsRepoB = 'document.body.innerText.includes("第二个仓库初始提交")';

  // 点击仓库行在两者间真实切换；切换仓库时清空提交说明输入框，不保留草稿，切回原仓库也不恢复
  const commitInputValue = 'document.querySelector(\'[data-testid="commit-message-input"]\').value';
  await page.evaluate(`(() => {
    const input = document.querySelector('[data-testid="commit-message-input"]');
    input.value = 'wip: 只属于 repoA 的说明';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  // 高亮在点击时就移到 repoB，不等快照返回；快照到达前两个标题栏显示进度条，更改与图表仍是 repoA
  await delayNextApiCall('/api/snapshot', 800);
  await page.clickSelector('[data-testid="repo-row"]', { index: 1 });
  assert.deepEqual(await page.evaluate(`({
    selected: [...document.querySelectorAll('[data-testid="repo-row"]')].map((row) => row.getAttribute('aria-selected') === 'true'),
    progress: ${progressActive('section-changes')} && ${progressActive('section-graph')},
    showsRepoB: ${showsRepoB},
  })`), { selected: [false, true], progress: true, showsRepoB: false }, '点击仓库行立即高亮，快照加载期间显示进度条');
  await page.waitFor(showsRepoB, { description: 'switch to repoB' });
  assert.equal(await page.evaluate(commitInputValue), '', '切换到 repoB 后提交说明输入框应为空');
  assert.deepEqual(await repoRowsState(), [
    { name: 'repoA', selected: false, status: ['main'] },
    { name: 'repoB', selected: true, status: ['develop'] },
  ], '非当前仓库只显示分支，不显示同步状态');

  await page.clickSelector('[data-testid="repo-row"]', { index: 0 });
  await page.waitFor(
    'document.body.innerText.includes("tag multi-ref baseline")',
    { description: 'switch back to repoA' },
  );
  assert.equal(await page.evaluate(commitInputValue), '', '切回 repoA 后不恢复原来的草稿');

  // 切换请求失败时高亮回到仍在显示的 repoA，并提示错误。只拦截切到 repoB 的快照，后台刷新的快照照常放行
  await page.evaluate(`(() => {
    const repoBId = document.querySelectorAll('[data-testid="repo-row"]')[1].dataset.repoId;
    const originalFetch = window.fetch;
    window.fetch = (input, init) => {
      const isSwitchToRepoB = new URL(String(input), location.href).pathname === '/api/snapshot'
        && JSON.parse(init.body).selectedRepoId === repoBId;
      if (!isSwitchToRepoB) return originalFetch.call(window, input, init);
      window.fetch = originalFetch;
      const body = JSON.stringify({
        ok: false,
        error: {
          code: 'GIT_ERROR',
          message: 'snapshot failed',
          detail: 'fatal: mock detail line 1\\nfatal: mock detail line 2',
        },
      });
      return Promise.resolve(new Response(body, { status: 500, headers: { 'Content-Type': 'application/json' } }));
    };
  })()`);
  await page.clickSelector('[data-testid="repo-row"]', { index: 1 });
  await page.waitFor('Boolean(document.querySelector("[data-testid=toast-error]"))', { description: 'repo switch failure toast' });
  assert.deepEqual((await repoRowsState()).map((row) => row.selected), [true, false], '切换失败后高亮回到 repoA');
  assert.equal(await page.evaluate(showsRepoB), false, '切换失败后仍显示 repoA');
  // 验证错误提示可划选并支持一键复制带原始换行的完整文案
  const toastCopyCheck = await page.evaluate(`(() => {
    const toast = document.querySelector('[data-testid="toast-error"]');
    const toastStyle = getComputedStyle(toast);
    window.__gwCopiedToastText = null;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => {
          window.__gwCopiedToastText = text;
        },
      },
    });
    return {
      pointerEvents: toastStyle.pointerEvents,
      userSelect: toastStyle.userSelect,
      hasCopyBtn: Boolean(toast.querySelector('[data-testid="toast-copy-btn"]')),
    };
  })()`);
  assert.deepEqual(toastCopyCheck, {
    pointerEvents: 'auto',
    userSelect: 'text',
    hasCopyBtn: true,
  });
  await page.clickSelector('[data-testid="toast-error"] [data-testid="toast-copy-btn"]');
  await page.waitFor(
    'Boolean(document.querySelector(\'[data-testid="toast-error"] [data-testid="toast-copy-btn"].is-copied\'))',
    { description: 'toast copy button feedback state' },
  );
  const copiedToastText = await page.evaluate('window.__gwCopiedToastText');
  assert.equal(
    copiedToastText,
    'Git 命令执行失败，请检查详细信息或在终端重试。\nfatal: mock detail line 1\nfatal: mock detail line 2',
  );
  await page.clickSelector('[data-testid="toast-error"] [data-testid="toast-close-btn"]');
  await page.waitFor('!document.querySelector("[data-testid=toast-error]")', { description: 'error toast dismissed' });

  // 验证 auto 范围引用徽标：当前分支带名称，上游只显示云图标，标签等无关引用不显示
  const autoBadges = await page.evaluate(`(() => {
    const row = document.querySelector('[data-testid="commit-row"][data-commit-sha="${fixtures.taggedSha}"]');
    return [...row.querySelectorAll('.gw-ref-badge')].map((badge) => ({
      icon: [...badge.querySelector('.gw-ref-badge-icon').classList].find((name) => name.startsWith('is-')),
      name: badge.querySelector('.gw-ref-badge-name')?.textContent ?? null,
    }));
  })()`);
  assert.deepEqual(autoBadges, [
    { icon: 'is-target', name: 'main' },
    { icon: 'is-cloud', name: null },
  ]);

  // 验证双区分隔条可拖拽、上下折叠切换正常
  const beforeDrag = await page.evaluate(`(() => ({
    changesH: document.querySelector('[data-testid="section-changes"]').getBoundingClientRect().height,
    graphH: document.querySelector('[data-testid="section-graph"]').getBoundingClientRect().height,
    valuenow: Number(document.querySelector('[data-testid="pane-sash"]').getAttribute('aria-valuenow')),
  }))()`);
  await page.dragBy('[data-testid="pane-sash"]', 0, 72);
  const afterDragDown = await page.evaluate(`(() => ({
    changesH: document.querySelector('[data-testid="section-changes"]').getBoundingClientRect().height,
    graphH: document.querySelector('[data-testid="section-graph"]').getBoundingClientRect().height,
    valuenow: Number(document.querySelector('[data-testid="pane-sash"]').getAttribute('aria-valuenow')),
  }))()`);
  assert.ok(afterDragDown.changesH > beforeDrag.changesH + 20, '向下拖拽分隔条应增大上区高度');
  assert.ok(afterDragDown.graphH < beforeDrag.graphH - 20, '向下拖拽分隔条应减小下区高度');
  assert.ok(afterDragDown.valuenow > beforeDrag.valuenow);

  // 拖回偏上位置，确保后续中部行详情卡在视口内有充足空间向下弹出
  await page.dragBy('[data-testid="pane-sash"]', 0, -110);

  // 测试上下区折叠与恢复
  await page.clickSelector('[data-testid="changes-collapse-btn"]');
  const changesCollapsedState = await page.evaluate(`(() => ({
    changesCollapsed: document.querySelector('[data-testid="section-changes"]').classList.contains('is-collapsed'),
    sashHidden: document.querySelector('[data-testid="pane-sash"]').classList.contains('hidden'),
    graphSole: document.querySelector('[data-testid="section-graph"]').classList.contains('is-expanded-sole'),
  }))()`);
  assert.deepEqual(changesCollapsedState, { changesCollapsed: true, sashHidden: true, graphSole: true });
  await page.clickSelector('[data-testid="changes-collapse-btn"]');

  await page.clickSelector('[data-testid="graph-collapse-btn"]');
  const graphCollapsedState = await page.evaluate(`(() => ({
    graphCollapsed: document.querySelector('[data-testid="section-graph"]').classList.contains('is-collapsed'),
    sashHidden: document.querySelector('[data-testid="pane-sash"]').classList.contains('hidden'),
    changesSole: document.querySelector('[data-testid="section-changes"]').classList.contains('is-expanded-sole'),
  }))()`);
  assert.deepEqual(graphCollapsedState, { graphCollapsed: true, sashHidden: true, changesSole: true });
  await page.clickSelector('[data-testid="graph-collapse-btn"]');
  await page.waitFor('!document.querySelector("[data-testid=pane-sash]").classList.contains("hidden")', {
    description: 'restore both panes',
  });

  // 验证 Standalone 点击更改文件显示提示 Toast
  await page.clickSelector('[data-testid="change-file-unstaged"][data-file-path="README.md"]');
  await page.waitFor(
    'document.querySelector("[data-testid=toast-info]")?.textContent?.includes("Antigravity 桌面端辅助栏")',
    { description: 'standalone file preview toast' },
  );

  // 未跟踪目录显示按文件夹名匹配的文件夹图标，标签为文件夹名、描述为上级目录
  await page.waitFor(
    '(() => { const img = document.querySelector(\'[data-testid="change-file-unstaged"][data-file-path="docs/public/"] img.gw-file-icon\'); return Boolean(img?.complete && img.naturalWidth > 0); })()',
    { description: 'untracked folder icon loaded' },
  );
  const untrackedFolderRow = await page.evaluate(`(() => {
    const row = document.querySelector('[data-testid="change-file-unstaged"][data-file-path="docs/public/"]');
    return {
      iconPath: new URL(row.querySelector('img.gw-file-icon').src).pathname,
      name: row.querySelector('.gw-file-name').textContent,
      dir: row.querySelector('.gw-file-dir').textContent,
    };
  })()`);
  assert.deepEqual(untrackedFolderRow, { iconPath: '/file-icons/folder_type_public.svg', name: 'public', dir: 'docs' });

  // 更改区只滚动文件列表：列表滚到底时提交输入框原地不动，更改区本身不滚动
  await page.setViewport(460, 480);
  const changesScroll = await page.evaluate(`new Promise((resolve) => {
    const body = document.querySelector('[data-testid="section-changes-body"]');
    const list = document.querySelector('[data-testid="changes-groups"]');
    const input = document.querySelector('[data-testid="commit-message-input"]');
    const inputTopBefore = input.getBoundingClientRect().top;
    list.scrollTop = list.scrollHeight;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      resolve({
        listOverflow: list.scrollHeight - list.clientHeight,
        listScrolled: list.scrollTop > 0,
        bodyScrollTop: body.scrollTop,
        inputMoved: Math.abs(input.getBoundingClientRect().top - inputTopBefore),
      });
      list.scrollTop = 0;
    }));
  })`);
  assert.ok(changesScroll.listOverflow > 0, `文件列表需要溢出才能验证滚动: ${JSON.stringify(changesScroll)}`);
  assert.deepEqual(
    { listScrolled: changesScroll.listScrolled, bodyScrollTop: changesScroll.bodyScrollTop, inputMoved: changesScroll.inputMoved },
    { listScrolled: true, bodyScrollTop: 0, inputMoved: 0 },
  );
  await page.setViewport(460, 760);

  // 验证 MM 双态文件存在于 staged 和 unstaged，放弃未暂存保留暂存区
  const mmBefore = await page.evaluate(`(() => ({
    inStaged: Boolean(document.querySelector('[data-testid="change-file-staged"][data-file-path="src/mm-双态.txt"]')),
    inUnstaged: Boolean(document.querySelector('[data-testid="change-file-unstaged"][data-file-path="src/mm-双态.txt"]')),
  }))()`);
  assert.deepEqual(mmBefore, { inStaged: true, inUnstaged: true });

  await page.hoverSelector('[data-testid="change-file-unstaged"][data-file-path="src/mm-双态.txt"]');
  await page.clickSelector('[data-testid="change-file-unstaged"][data-file-path="src/mm-双态.txt"] [data-testid="file-discard-btn"]');
  await page.waitFor('!document.querySelector("[data-testid=modal-overlay]").classList.contains("hidden")', {
    description: 'discard MM unstaged confirm modal',
  });
  await page.clickSelector('[data-testid="modal-confirm-btn"]');
  await page.waitFor(
    '!document.querySelector(\'[data-testid="change-file-unstaged"][data-file-path="src/mm-双态.txt"]\')',
    { description: 'MM unstaged entry removed after discard' },
  );
  assert.equal(
    fs.readFileSync(path.join(fixtures.repoA, 'src', 'mm-双态.txt'), 'utf8'),
    'v2-staged\n',
    '放弃 MM 未暂存修改时必须保留暂存区内容 v2-staged',
  );
  assert.equal(
    await page.evaluate('Boolean(document.querySelector(\'[data-testid="change-file-staged"][data-file-path="src/mm-双态.txt"]\'))'),
    true,
  );

  // 验证未跟踪文件删除弹出危险确认：取消后文件仍在，确认后从磁盘移除
  await page.hoverSelector('[data-testid="change-file-unstaged"][data-file-path="temp-未跟踪.txt"]');
  await page.clickSelector('[data-testid="change-file-unstaged"][data-file-path="temp-未跟踪.txt"] [data-testid="file-delete-untracked-btn"]');
  await page.waitFor('document.querySelector("[data-testid=modal-dialog]").classList.contains("is-danger")', {
    description: 'danger modal for untracked file delete',
  });
  await page.clickSelector('[data-testid="modal-cancel-btn"]');
  await page.waitFor('document.querySelector("[data-testid=modal-overlay]").classList.contains("hidden")', {
    description: 'danger modal closed on cancel',
  });
  assert.equal(fs.existsSync(fixtures.untrackedPath), true, '取消危险确认后未跟踪文件必须仍在磁盘上');

  await page.hoverSelector('[data-testid="change-file-unstaged"][data-file-path="temp-未跟踪.txt"]');
  await page.clickSelector('[data-testid="change-file-unstaged"][data-file-path="temp-未跟踪.txt"] [data-testid="file-delete-untracked-btn"]');
  await page.waitFor('document.querySelector("[data-testid=modal-dialog]").classList.contains("is-danger")', {
    description: 'danger modal reopened',
  });
  await page.clickSelector('[data-testid="modal-confirm-btn"]');
  await page.waitFor(
    '!document.querySelector(\'[data-testid="change-file-unstaged"][data-file-path="temp-未跟踪.txt"]\')',
    { description: 'untracked file removed from UI' },
  );
  assert.equal(fs.existsSync(fixtures.untrackedPath), false, '确认后未跟踪文件必须真实从磁盘移除');

  // 取消暂存 src/mm-双态.txt 使仓库进入「仅有未暂存更改」状态，随后测试空说明校验 -> 自动暂存提交 -> 推送更改 1↑
  await page.hoverSelector('[data-testid="change-file-staged"][data-file-path="src/mm-双态.txt"]');
  await page.clickSelector('[data-testid="change-file-staged"][data-file-path="src/mm-双态.txt"] [data-testid="file-unstage-btn"]');
  await page.waitFor('!document.querySelector("[data-testid=changes-group-staged]")', {
    description: 'staged group emptied',
  });

  // 空说明点击主按钮：触发校验提示并自动聚焦 textarea
  await page.clickSelector('[data-testid="commit-primary-btn"]');
  const emptyValidation = await page.evaluate(`(() => {
    const input = document.querySelector('[data-testid="commit-message-input"]');
    const msg = document.querySelector('[data-testid="commit-validation-msg"]');
    return {
      hasErrorClass: input.classList.contains('has-error'),
      msgVisible: !msg.classList.contains('hidden'),
      focused: document.activeElement === input,
    };
  })()`);
  assert.deepEqual(emptyValidation, { hasErrorClass: true, msgVisible: true, focused: true });

  const successToastCount = 'document.querySelectorAll("[data-testid=toast-success]").length';

  // 填写说明后点击提交 -> 弹「自动暂存全部」模态框 -> 确认写入 Git 提交 -> 主按钮切换为「同步更改 1↑」
  await page.insertText('feat: 浏览器端到端自动暂存提交');
  await page.clickSelector('[data-testid="commit-primary-btn"]');
  await page.waitFor(
    '!document.querySelector("[data-testid=modal-overlay]").classList.contains("hidden") && !document.querySelector("[data-testid=modal-dialog]").classList.contains("is-danger")',
    { description: 'autoStageAll confirm modal' },
  );
  // 提交进行中同 VS Code：「更改」标题栏底边显示进度条，按钮保留「提交」文案并禁用，悬停提示为「正在提交更改...」
  await delayNextApiCall('/api/commit', 800);
  await page.clickSelector('[data-testid="modal-confirm-btn"]');
  await page.waitFor(
    `${progressActive('section-changes')} && document.querySelector('[data-testid="commit-primary-btn"]').title === '正在提交更改...'`,
    { description: 'commit in progress' },
  );
  const committingButton = await page.evaluate(`(() => {
    const btn = document.querySelector('[data-testid="commit-primary-btn"]');
    return [btn.querySelector('.gw-primary-btn-label').textContent, btn.disabled];
  })()`);
  assert.deepEqual(committingButton, ['提交', true]);
  const changesBar = await page.evaluate(`(() => {
    const header = document.querySelector('[data-testid="changes-section-header"]').getBoundingClientRect();
    const bar = document.querySelector('[data-testid="changes-section-header"] [data-testid="progress-bar"]').getBoundingClientRect();
    return { height: bar.height, atHeaderBottom: Math.round(bar.bottom) === Math.round(header.bottom), fullWidth: Math.round(bar.width) === Math.round(header.width) };
  })()`);
  assert.deepEqual(changesBar, { height: 2, atHeaderBottom: true, fullWidth: true }, '进度条是贴在标题栏底边的 2px 横条');

  await page.waitFor(
    'document.querySelectorAll("[data-testid^=change-file-]").length === 0 && document.querySelector("[data-testid=commit-primary-btn]").dataset.actionState === "sync"',
    { description: 'post-commit clean state and Sync Changes button' },
  );
  const syncButton = await page.evaluate(`(() => {
    const btn = document.querySelector('[data-testid="commit-primary-btn"]');
    return { label: btn.querySelector('.gw-primary-btn-label').textContent, counts: [...btn.querySelectorAll('.gw-primary-btn-count')].map((el) => el.textContent), title: btn.title };
  })()`);
  assert.deepEqual(syncButton, { label: '同步更改', counts: ['1'], title: '将 1 个提交推送到 origin/main' }, '只领先时同 VS Code 显示同步更改');
  assert.deepEqual((await repoRowsState())[0].status, ['main', '0↓ 1↑'], '存储库行的同步状态随之更新');

  // 图表 HEAD 上方出现「传出的更改」，展开后列出合并基到 HEAD 的改动文件
  const outgoingRowSelector = '[data-testid="commit-row"][data-commit-sha="scm-graph-outgoing-changes"]';
  const outgoingLabel = await page.evaluate(`(() => {
    const row = document.querySelector('${outgoingRowSelector}');
    return row ? [row.querySelector('.gw-commit-subject').textContent, row.querySelector('.gw-commit-author').textContent, row.nextElementSibling.classList.contains('is-current')] : null;
  })()`);
  assert.deepEqual(outgoingLabel, ['传出的更改', 'main', true]);
  await page.clickSelector(outgoingRowSelector);
  await page.waitFor(
    `document.querySelectorAll('[data-testid="commit-files"][data-commit-sha="scm-graph-outgoing-changes"] [data-testid="commit-file-row"]').length > 0`,
    { description: 'outgoing changes files expanded' },
  );
  const outgoingFiles = await page.evaluate(`[...document.querySelectorAll('[data-testid="commit-files"][data-commit-sha="scm-graph-outgoing-changes"] [data-testid="commit-file-row"]')].map((row) => row.dataset.filePath).sort()`);
  const committedFiles = (await execGit(['-c', 'core.quotepath=false', 'diff', '--name-only', '@{upstream}', 'HEAD'], fixtures.repoA))
    .split('\n').filter(Boolean).sort();
  assert.deepEqual(outgoingFiles, committedFiles);
  await page.clickSelector(outgoingRowSelector);

  // 同 VS Code：操作成功不弹提示，面板本身的变化就是反馈
  assert.equal(await page.evaluate(successToastCount), 0, '提交成功后不弹提示');
  assert.equal(await execGit(['log', '-1', '--pretty=%s'], fixtures.repoA), 'feat: 浏览器端到端自动暂存提交');

  // 点击同步更改 1↑：进行中文案不变、同步图标旋转、按钮禁用，「更改」标题栏底边显示进度条；
  // 完成后真实推到 Bare 远端，恢复干净禁用态，传出的更改随之消失，不弹提示
  await delayNextApiCall('/api/remote/sync', 800);
  await page.clickSelector('[data-testid="commit-primary-btn"]');
  await page.waitFor(
    `document.querySelector("[data-testid=commit-primary-btn]").dataset.actionState === "syncing" && ${progressActive('section-changes')}`,
    { description: 'sync in progress' },
  );
  const syncingButton = await page.evaluate(`(() => {
    const btn = document.querySelector('[data-testid="commit-primary-btn"]');
    return [btn.querySelector('.gw-primary-btn-label').textContent, btn.disabled, getComputedStyle(btn.querySelector('.gw-icon')).animationName];
  })()`);
  assert.deepEqual(syncingButton, ['同步更改', true, 'gw-spin']);
  await page.waitFor(
    `document.querySelector("[data-testid=commit-primary-btn]").dataset.actionState === "clean-disabled" && !document.querySelector('${outgoingRowSelector}')`,
    { description: 'post-sync clean-disabled state' },
  );
  const localHead = await execGit(['rev-parse', 'HEAD'], fixtures.repoA);
  const remoteMain = await execGit(['rev-parse', 'refs/heads/main'], fixtures.remoteA);
  assert.equal(localHead, remoteMain, '点击同步后 Bare 远端 refs/heads/main 必须同步到最新提交');
  assert.equal(await page.evaluate(successToastCount), 0, '同步成功后不弹提示');

  // 点击图表顶栏刷新：请求进行中「更改」与「图表」标题栏底边都显示进度条，结束后隐藏
  await delayNextApiCall('/api/snapshot', 800);
  await page.clickSelector('[data-testid="graph-refresh-btn"]');
  await page.waitFor(`${progressActive('section-graph')} && ${progressActive('section-changes')}`, {
    description: 'refresh progress shown',
  });
  await page.waitFor(`!${progressActive('section-graph')} && !${progressActive('section-changes')}`, {
    description: 'refresh progress hidden',
  });
  assert.equal(
    await page.evaluate('document.querySelectorAll("[data-testid=toast-success], [data-testid=toast-info]").length'),
    0,
    '刷新成功后不弹提示',
  );

  // 终端提交与文件写入触发的后台刷新不显示进度条：记录两条进度条在此期间是否亮过
  await page.evaluate(`(() => {
    window.__gwProgressShownCount = 0;
    window.__gwProgressObserver = new MutationObserver((records) => {
      for (const record of records) {
        if (record.target.classList.contains('is-active') && !record.oldValue.includes('is-active')) window.__gwProgressShownCount += 1;
      }
    });
    for (const bar of document.querySelectorAll('[data-testid="progress-bar"]')) {
      window.__gwProgressObserver.observe(bar, { attributes: true, attributeFilter: ['class'], attributeOldValue: true });
    }
  })()`);

  // 工作区有改动时点击存储库行的同步状态：只推送，不动工作区里的改动，也不切换仓库（同 VS Code 状态栏的同步按钮）
  writeRepoFile(fixtures.repoA, 'external-sync.txt', 'external\n');
  await execGit(['add', '--', 'external-sync.txt'], fixtures.repoA);
  await execGit(['commit', '-m', 'chore: 终端里的提交'], fixtures.repoA);
  const dirtyPath = writeRepoFile(fixtures.repoA, 'dirty-while-sync.txt', 'dirty\n');
  const dirtyRowSelector = '[data-testid="change-file-unstaged"][data-file-path="dirty-while-sync.txt"]';
  await page.waitFor(
    `document.querySelector('[data-testid="repo-sync-btn"]')?.textContent === '0↓ 1↑' && Boolean(document.querySelector('${dirtyRowSelector}'))`,
    { description: 'external commit and dirty file shown', timeoutMs: 10_000 },
  );
  assert.equal(await page.evaluate('document.querySelector("[data-testid=commit-primary-btn]").dataset.actionState'), 'commit');
  assert.equal(
    await page.evaluate('window.__gwProgressObserver.disconnect(), window.__gwProgressShownCount'),
    0,
    '后台刷新（终端提交后的完整快照、文件写入后的 status）不显示进度条',
  );
  await delayNextApiCall('/api/remote/sync', 800);
  await page.clickSelector('[data-testid="repo-sync-btn"]');
  await page.waitFor(
    `${progressActive('section-changes')} && Boolean(document.querySelector('[data-testid="repo-row"] .gw-icon.is-spinning'))`,
    { description: 'repo row sync in progress' },
  );
  await page.waitFor(
    `(() => { const btn = document.querySelector('[data-testid="repo-sync-btn"]'); return btn?.textContent === '' && !btn.disabled; })()`,
    { description: 'repo row sync finished' },
  );
  assert.equal(
    await execGit(['rev-parse', 'refs/heads/main'], fixtures.remoteA),
    await execGit(['rev-parse', 'HEAD'], fixtures.repoA),
    '存储库行同步把终端里的提交推到远端',
  );
  assert.equal(fs.readFileSync(dirtyPath, 'utf8'), 'dirty\n', '同步不动工作区里的改动');
  assert.equal(await page.evaluate(`Boolean(document.querySelector('${dirtyRowSelector}'))`), true);
  assert.deepEqual((await repoRowsState()).map((row) => row.selected), [true, false], '点同步状态不切换仓库');
  fs.rmSync(dirtyPath);
  await page.waitFor('document.querySelectorAll("[data-testid^=change-file-]").length === 0', { description: 'dirty file removed' });
  // 撤回终端里的提交，后续详情卡等步骤按行号依赖原来的提交历史
  await execGit(['reset', '--hard', localHead], fixtures.repoA);
  await execGit(['push', '--force', 'origin', 'main'], fixtures.repoA);
  await page.waitFor(
    `document.querySelector('[data-testid="commit-row"]')?.dataset.commitSha === '${localHead}' && document.querySelector('[data-testid="repo-sync-btn"]')?.textContent === ''`,
    { description: 'commit history restored', timeoutMs: 10_000 },
  );

  // 点击含 Merge 分支的提交行展开文件清单：真实显示文件、历史已删文件不可点击、SVG 穿行竖线连续
  await page.clickSelector(`[data-testid="commit-row"][data-commit-sha="${fixtures.mergeSha}"]`);
  await page.waitFor(
    `document.querySelectorAll('[data-testid="commit-files"][data-commit-sha="${fixtures.mergeSha}"] [data-testid="commit-file-row"]').length >= 3`,
    { description: 'expand merge commit files' },
  );
  const mergeExpandCheck = await page.evaluate(`(() => {
    const filesWrap = document.querySelector('[data-testid="commit-files"][data-commit-sha="${fixtures.mergeSha}"]');
    const fileRows = [...filesWrap.querySelectorAll('[data-testid="commit-file-row"]')];
    const deletedRow = fileRows.find((r) => r.dataset.filePath === 'legacy/已删除文件.txt');
    const existingRow = fileRows.find((r) => r.dataset.filePath === '目录/中文文件.txt');
    const lineCountsPerRow = fileRows.map((row) => {
      const lines = [...row.querySelectorAll('svg.gw-graph-placeholder path')];
      const continuous = lines.every((ln) => /^M \\d+ 0 V 22$/.test(ln.getAttribute('d')));
      return { count: lines.length, continuous };
    });
    return {
      filePaths: fileRows.map((r) => r.dataset.filePath),
      deletedDisabled: Boolean(deletedRow?.disabled && deletedRow.classList.contains('is-missing') && deletedRow.getAttribute('aria-disabled') === 'true'),
      existingEnabled: Boolean(existingRow && !existingRow.disabled),
      lineCountsPerRow,
    };
  })()`);
  assert.ok(mergeExpandCheck.filePaths.includes('legacy/已删除文件.txt'));
  assert.ok(mergeExpandCheck.filePaths.includes('目录/中文文件.txt'));
  assert.equal(mergeExpandCheck.deletedDisabled, true, '历史已删文件必须禁用且置灰');
  assert.equal(mergeExpandCheck.existingEnabled, true, '现存提交文件必须可点击');
  for (const rowSvg of mergeExpandCheck.lineCountsPerRow) {
    assert.ok(rowSvg.count >= 2, 'Merge 分支展开行处 SVG 拓扑列应保留多条穿行竖线');
    assert.equal(rowSvg.continuous, true, '展开行穿行竖线必须从 y=0 贯穿至 y=22 无断口');
  }

  // 验证提交列表项及可见分支标签不挂原生 title，避免 hover 弹出原生文字 tooltip 遮挡悬浮卡片
  const nativeTooltipCheck = await page.evaluate(`(() => {
    const rowsWithTitle = [...document.querySelectorAll('[data-testid="commit-row"]')].filter((el) => el.hasAttribute('title')).length;
    const pillsWithTitle = [...document.querySelectorAll('[data-testid="commit-row"] .gw-ref-badge')].filter((el) => el.hasAttribute('title')).length;
    return { rowsWithTitle, pillsWithTitle };
  })()`);
  assert.deepEqual(nativeTooltipCheck, { rowsWithTitle: 0, pillsWithTitle: 0 });

  // 详情卡只由行尾「查看提交详情」按钮打开：悬停提交行超过旧版 260ms 悬停延迟也不得弹出；再次点击按钮或点右上角关闭按钮关闭。
  // 第 1、2 条向上弹出且不溢出视口，中部提交向下弹出；卡片宽度对齐侧边栏，无正文时提交说明只有标题一块
  const checkCommitPopoverPlacement = async (rowIndex, expectedPlacement, { expectBody = null, closeVia = 'detailBtn' } = {}) => {
    await page.hoverSelector('[data-testid="commit-row"]', { index: rowIndex });
    await page.waitFor(
      `(() => {
        const rows = document.querySelectorAll('[data-testid="commit-row"]');
        const btn = rows[${rowIndex}]?.querySelector('[data-testid="commit-detail-btn"]');
        return Boolean(btn && btn.getBoundingClientRect().width > 0);
      })()`,
      { description: `hover detail button visible on row ${rowIndex}` },
    );
    const openedByHover = await page.evaluate(
      'new Promise((resolve) => setTimeout(() => resolve(!document.querySelector("[data-testid=commit-popover]").classList.contains("hidden")), 400))',
    );
    assert.equal(openedByHover, false, '悬停提交行不得弹出详情卡');
    const detailBtnTitle = await page.evaluate(
      `document.querySelectorAll('[data-testid="commit-row"]')[${rowIndex}].querySelector('[data-testid="commit-detail-btn"]').title`,
    );
    assert.equal(detailBtnTitle, '查看提交详情');

    const clickDetailBtn = () => page.evaluate(`(() => {
      document.querySelectorAll('[data-testid="commit-row"]')[${rowIndex}].querySelector('[data-testid="commit-detail-btn"]').click();
    })()`);
    await clickDetailBtn();
    await page.waitFor(
      '(() => { const p = document.querySelector("[data-testid=commit-popover]"); return Boolean(p && !p.classList.contains("hidden") && p.querySelector(".gw-popover-stats")); })()',
      { description: `popover opened and loaded for row ${rowIndex}` },
    );
    const placementInfo = await page.evaluate(`(() => {
      const p = document.querySelector('[data-testid="commit-popover"]');
      const r = p.getBoundingClientRect();
      const author = p.querySelector('.gw-popover-person');
      const authorRect = author ? author.getBoundingClientRect() : null;
      const markdown = p.querySelector('.gw-markdown');
      const closeBtn = p.querySelector('[data-testid="popover-close-btn"]');
      const closeRect = closeBtn.getBoundingClientRect();
      // 卡片内容超高时右侧有滚动条，按钮贴的是内容区右缘
      const contentRight = r.left + p.clientLeft + p.clientWidth;
      const authorRange = document.createRange();
      authorRange.selectNodeContents(author);
      return {
        closeTitle: closeBtn.title,
        closeAtTopRight: closeRect.right <= contentRight && contentRight - closeRect.right <= 8 && closeRect.top - r.top <= 8,
        authorClearOfClose: [...authorRange.getClientRects()].every(
          (line) => line.right <= closeRect.left + 0.5 || line.top >= closeRect.bottom - 0.5,
        ),
        placement: p.dataset.placement,
        width: r.width,
        expectedMaxWidth: window.innerWidth - 16,
        scrollTop: p.scrollTop,
        authorVisible: Boolean(authorRect && authorRect.height > 0 && authorRect.top >= r.top - 1),
        authorText: author ? author.textContent : '',
        authorIconCount: author ? author.querySelectorAll('svg.gw-icon').length : 0,
        markdownBlockCount: markdown ? markdown.children.length : 0,
        markdownText: markdown ? markdown.textContent : '',
        markdownListCode: markdown?.querySelector('ul > li > code')?.textContent ?? null,
        statsText: p.querySelector('.gw-popover-stats').textContent,
        rowActive: document.querySelectorAll('[data-testid="commit-row"]')[${rowIndex}].classList.contains('is-popover-active'),
        withinViewport: r.top >= -0.5 && r.left >= -0.5 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5,
      };
    })()`);
    assert.equal(placementInfo.placement, expectedPlacement, `第 ${rowIndex + 1} 条提交详情卡方向应为 ${expectedPlacement}`);
    assert.equal(placementInfo.withinViewport, true, `第 ${rowIndex + 1} 条提交详情卡不得溢出视口`);
    assert.ok(
      Math.abs(placementInfo.width - placementInfo.expectedMaxWidth) <= 1.5,
      `悬浮详情卡宽度应随侧边栏自适应: actual=${placementInfo.width}, expected=${placementInfo.expectedMaxWidth}`,
    );
    assert.equal(placementInfo.scrollTop, 0, '打开提交详情卡时应位于顶部');
    assert.equal(placementInfo.authorVisible, true, '提交详情卡顶部作者行必须完整可见');
    // 作者行：账号图标 + 作者名 + 时钟图标 + 相对时间（年月日 时:分）
    assert.equal(placementInfo.authorIconCount, 2, '作者行应有账号图标与时钟图标');
    assert.match(placementInfo.authorText, /(刚刚|前) \(\d{4}年\d{1,2}月\d{1,2}日 \d{1,2}:\d{2}\)$/);
    assert.equal(placementInfo.rowActive, true, '打开详情卡的提交行应保持高亮');
    if (expectBody === false) {
      assert.equal(placementInfo.markdownBlockCount, 1, '无提交正文时提交说明只渲染标题一块');
    } else if (typeof expectBody === 'string') {
      assert.ok(placementInfo.markdownBlockCount > 1, '存在提交正文时应渲染正文块');
      assert.ok(placementInfo.markdownText.includes(expectBody));
      assert.equal(placementInfo.markdownListCode, 'CHANGELOG.md', '正文中的列表与行内代码应按 Markdown 渲染');
    }
    assert.match(placementInfo.statsText, /^已更改 \d+ 个文件/);
    assert.equal(placementInfo.closeTitle, '关闭提交详情');
    assert.equal(placementInfo.closeAtTopRight, true, '关闭按钮应位于详情卡右上角');
    assert.equal(placementInfo.authorClearOfClose, true, '作者行文字应绕开关闭按钮');

    if (closeVia === 'closeBtn') {
      await page.evaluate('document.querySelector("[data-testid=popover-close-btn]").click()');
    } else {
      await clickDetailBtn();
    }
    await page.waitFor('document.querySelector("[data-testid=commit-popover]").classList.contains("hidden")', {
      description: `${closeVia} closes popover`,
    });
  };

  // 先折叠 Merge 文件列表以免第 3+ 行位置下移，测第 1/2 条向上、中部第 9 条向下，以及宽侧边栏（620px）下卡片宽度跟随扩展
  await page.clickSelector('[data-testid="graph-more-btn"]');
  await page.clickSelector('[data-testid="graph-menu-collapse-all"]');
  await page.waitFor('document.querySelectorAll("[data-testid=commit-files]").length === 0', {
    description: 'collapse all expanded commits',
  });

  await checkCommitPopoverPlacement(0, 'above', { expectBody: false });
  await checkCommitPopoverPlacement(1, 'above', { expectBody: 'Baseline release notes' });
  await checkCommitPopoverPlacement(8, 'below', { expectBody: false, closeVia: 'closeBtn' });

  await page.setViewport(620, 760);
  await checkCommitPopoverPlacement(1, 'above', { expectBody: 'Baseline release notes' });

  // 打开详情卡的提交行只滚出一部分时卡片保持打开，整行滚出图表可视区时卡片随之关闭
  await page.setViewport(460, 480);
  await page.evaluate(`document.querySelectorAll('[data-testid="commit-row"]')[1].querySelector('[data-testid="commit-detail-btn"]').click()`);
  await page.waitFor('!document.querySelector("[data-testid=commit-popover]").classList.contains("hidden")', {
    description: 'popover opened before scrolling its row out',
  });
  const scrollOffsets = await page.evaluate(`(() => {
    const body = document.querySelector('[data-testid="section-graph-body"]');
    const bodyTop = body.getBoundingClientRect().top;
    const rowRect = document.querySelectorAll('[data-testid="commit-row"]')[1].getBoundingClientRect();
    return {
      partial: Math.round(rowRect.top - bodyTop + rowRect.height / 2),
      full: Math.ceil(rowRect.bottom - bodyTop) + 1,
      maxScroll: body.scrollHeight - body.clientHeight,
    };
  })()`);
  assert.ok(scrollOffsets.maxScroll >= scrollOffsets.full, `图表区需可滚动到第 2 行完全移出: ${JSON.stringify(scrollOffsets)}`);
  const scrollGraphBodyTo = (offset) => page.evaluate(`new Promise((resolve) => {
    document.querySelector('[data-testid="section-graph-body"]').scrollTop = ${offset};
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  })`);
  await scrollGraphBodyTo(scrollOffsets.partial);
  assert.equal(
    await page.evaluate('!document.querySelector("[data-testid=commit-popover]").classList.contains("hidden")'),
    true,
    '提交行仍露出一半时详情卡应保持打开',
  );
  await scrollGraphBodyTo(scrollOffsets.full);
  await page.waitFor('document.querySelector("[data-testid=commit-popover]").classList.contains("hidden")', {
    description: 'popover closes once its row scrolls out of view',
  });
  await scrollGraphBodyTo(0);
  await page.setViewport(460, 760);

  // 后台刷新不重建打开着的详情卡：卡片内容节点与选中的文字保持不变
  await page.evaluate(`(() => {
    document.querySelectorAll('[data-testid="commit-row"]')[1].querySelector('[data-testid="commit-detail-btn"]').click();
  })()`);
  await page.waitFor('Boolean(document.querySelector("[data-testid=commit-popover]:not(.hidden) .gw-popover-stats"))', {
    description: 'popover loaded before background refresh',
  });
  await page.evaluate(`(() => {
    const markdown = document.querySelector('[data-testid="commit-popover"] .gw-markdown');
    window.__popoverMarkdownBeforeRefresh = markdown;
    window.__commitRowBeforeRefresh = document.querySelector('[data-testid="commit-row"]');
    const range = document.createRange();
    range.selectNodeContents(markdown.firstElementChild);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  })()`);
  const refreshProbePath = writeRepoFile(fixtures.repoA, 'popover-refresh-probe.txt', 'probe\n');
  await page.waitFor(
    'Boolean(document.querySelector(\'[data-testid="change-file-unstaged"][data-file-path="popover-refresh-probe.txt"]\'))',
    { description: 'background refresh lists the probe file' },
  );
  const afterRefresh = await page.evaluate(`(() => {
    const popover = document.querySelector('[data-testid="commit-popover"]');
    return {
      graphRerendered: document.querySelector('[data-testid="commit-row"]') !== window.__commitRowBeforeRefresh,
      open: !popover.classList.contains('hidden'),
      sameContent: popover.querySelector('.gw-markdown') === window.__popoverMarkdownBeforeRefresh,
      selectionKept: getSelection().toString().length > 0,
    };
  })()`);
  assert.deepEqual(afterRefresh, { graphRerendered: true, open: true, sameContent: true, selectionKept: true });
  await page.evaluate('document.querySelector("[data-testid=popover-close-btn]").click()');
  fs.rmSync(refreshProbePath);
  await page.waitFor(
    '!document.querySelector(\'[data-testid="change-file-unstaged"][data-file-path="popover-refresh-probe.txt"]\')',
    { description: 'probe file removed from changes list' },
  );

  // 再展开 Merge 验证 ⋯ 菜单三项：搜索过滤、折叠全部、中英语言切换
  await page.clickSelector(`[data-testid="commit-row"][data-commit-sha="${fixtures.mergeSha}"]`);
  await page.waitFor('document.querySelectorAll("[data-testid=commit-files]").length === 1', {
    description: 're-expand merge commit before collapse-all check',
  });
  await page.clickSelector('[data-testid="graph-more-btn"]');
  await page.clickSelector('[data-testid="graph-menu-collapse-all"]');
  await page.waitFor('document.querySelectorAll("[data-testid=commit-files]").length === 0', {
    description: '⋯ menu collapse-all works',
  });

  // 自动 / 全部切换（验证侧分支 side/实验分支 显隐）
  const autoCount = await page.evaluate('document.querySelectorAll("[data-testid=commit-row]").length');
  assert.equal(await page.evaluate('document.body.innerText.includes("仅全部视图可见实验提交")'), false);
  await page.clickSelector('[data-testid="graph-scope-btn"]');
  await page.waitFor('document.body.innerText.includes("仅全部视图可见实验提交")', {
    description: 'all scope reveals side branch commit',
  });
  const allCount = await page.evaluate('document.querySelectorAll("[data-testid=commit-row]").length');
  assert.ok(allCount > autoCount);
  // 全部范围下 4 个标签：首个带名称单独显示，其余 3 个同色同图标归并为一个带数量的徽标
  const allScopeTagBadges = await page.evaluate(`(() => {
    const row = document.querySelector('[data-testid="commit-row"][data-commit-sha="${fixtures.taggedSha}"]');
    return [...row.querySelectorAll('.gw-ref-badge')]
      .filter((badge) => badge.querySelector('.gw-ref-badge-icon.is-tag'))
      .map((badge) => ({
        name: badge.querySelector('.gw-ref-badge-name')?.textContent ?? null,
        count: badge.querySelector('.gw-ref-badge-count')?.textContent ?? null,
      }));
  })()`);
  assert.equal(allScopeTagBadges.length, 2);
  assert.match(allScopeTagBadges[0].name, /^v1\.0\.[0-3]$/);
  assert.equal(allScopeTagBadges[0].count, null);
  assert.deepEqual(allScopeTagBadges[1], { name: null, count: '3' });
  await page.clickSelector('[data-testid="graph-scope-btn"]');
  await page.waitFor('!document.body.innerText.includes("仅全部视图可见实验提交")', {
    description: 'auto scope hides side branch commit',
  });

  // 本地搜索过滤
  await page.clickSelector('[data-testid="graph-more-btn"]');
  await page.clickSelector('[data-testid="graph-menu-toggle-search"]');
  await page.waitFor('!document.getElementById("graph-search-bar").classList.contains("hidden")', {
    description: 'search bar visible',
  });
  await page.clickSelector('[data-testid="graph-search-input"]');
  await page.insertText('张协作');
  await page.waitFor('document.querySelectorAll("[data-testid=commit-row]").length === 1', {
    description: 'search filters by Chinese author name',
  });
  await page.clickSelector('[data-testid="graph-search-clear"]');
  await page.waitFor(`document.querySelectorAll("[data-testid=commit-row]").length === ${autoCount}`, {
    description: 'search clear restores all commits',
  });

  // 中英语言切换
  await page.clickSelector('[data-testid="graph-more-btn"]');
  await page.clickSelector('[data-testid="graph-menu-switch-language"]');
  await page.waitFor('document.documentElement.lang === "en"', { description: 'switch to English' });
  const enLabels = await page.evaluate(`({
    changesTitle: document.getElementById('changes-section-title').textContent,
    graphTitle: document.getElementById('graph-section-title').textContent,
    scopeText: document.querySelector('[data-testid="graph-scope-btn"]').textContent,
  })`);
  assert.deepEqual(enLabels, { changesTitle: 'Changes', graphTitle: 'Graph', scopeText: 'Auto' });

  await page.clickSelector('[data-testid="graph-more-btn"]');
  await page.clickSelector('[data-testid="graph-menu-switch-language"]');
  await page.waitFor('document.documentElement.lang === "zh-CN"', { description: 'switch back to zh-CN' });

  // 验证重渲染与主题切换前后 commit-message-input 草稿与焦点及 :focus-visible 保持正常
  writeRepoFile(fixtures.repoA, 'README.md', '# Repo A\nfocus test edit\n');
  await page.waitFor(
    'Boolean(document.querySelector(\'[data-testid="change-file-unstaged"][data-file-path="README.md"]\'))',
    { description: 'fs.watch picks up disk change' },
  );

  await page.clickSelector('[data-testid="commit-message-input"]');
  await page.insertText('wip: 重渲染保焦草稿');
  await page.evaluate('document.documentElement.style.setProperty("--background", "#18181a")');
  await page.waitFor('document.documentElement.dataset.theme === "dark"', {
    description: 'theme switched to dark',
  });
  // 再次修改磁盘文件触发后台重渲染
  writeRepoFile(fixtures.repoA, 'src/core.js', 'export const version = 3;\n');
  await page.waitFor(
    'Boolean(document.querySelector(\'[data-testid="change-file-unstaged"][data-file-path="src/core.js"]\'))',
    { description: 'background re-render with core.js change' },
  );
  const inputFocusPreserved = await page.evaluate(`(() => {
    const input = document.querySelector('[data-testid="commit-message-input"]');
    return {
      activeIsInput: document.activeElement === input,
      draftValue: input.value,
      theme: document.documentElement.dataset.theme,
    };
  })()`);
  assert.deepEqual(inputFocusPreserved, {
    activeIsInput: true,
    draftValue: 'wip: 重渲染保焦草稿',
    theme: 'dark',
  });

  // 通过键盘 Tab 键进入 :focus-visible 并验证主题切换与局部重渲染后 :focus-visible 焦点状态不异常
  for (let step = 0; step < 6; step += 1) {
    await page.pressKey('Tab', 'Tab', 9);
    const hitRow = await page.evaluate(
      'document.activeElement?.dataset?.focusId === "file:unstaged:README.md" && document.activeElement.matches(":focus-visible")',
    );
    if (hitRow) break;
  }
  const keyboardFocusBefore = await page.evaluate(`(() => ({
    focusId: document.activeElement?.dataset?.focusId ?? null,
    focusVisible: Boolean(document.activeElement?.matches?.(':focus-visible')),
  }))()`);
  assert.equal(keyboardFocusBefore.focusId, 'file:unstaged:README.md');
  assert.equal(keyboardFocusBefore.focusVisible, true);

  await page.evaluate('document.documentElement.style.setProperty("--background", "#f7f7f8")');
  await page.waitFor('document.documentElement.dataset.theme === "light"', {
    description: 'theme switched back to light',
  });

  // 在 file:unstaged:README.md 保持 :focus-visible 状态下修改磁盘文件，触发 groupsEl 局部重渲染并校验焦点恢复
  writeRepoFile(fixtures.repoA, 'CHANGELOG.md', '## v1.0.1\n');
  await page.waitFor(
    'Boolean(document.querySelector(\'[data-testid="change-file-unstaged"][data-file-path="CHANGELOG.md"]\'))',
    { description: 'groupsEl partial re-render after file edit' },
  );
  const focusAfterRerender = await page.evaluate(`(() => ({
    focusId: document.activeElement?.dataset?.focusId ?? null,
    focusVisible: Boolean(document.activeElement?.matches?.(':focus-visible')),
    notBody: document.activeElement !== document.body && document.activeElement !== null,
  }))()`);
  assert.equal(focusAfterRerender.notBody, true);
  assert.equal(focusAfterRerender.focusId, 'file:unstaged:README.md');
  assert.equal(focusAfterRerender.focusVisible, true);

  // 行尾按钮与分组标题按钮只在获得焦点或悬停时显示：焦点停在这类按钮上时重渲染，焦点仍回到同一按钮
  const tabUntilFocused = async (focusId, { shift = false } = {}) => {
    for (let step = 0; step < 12; step += 1) {
      if (await page.evaluate(`document.activeElement?.dataset?.focusId === ${JSON.stringify(focusId)}`)) break;
      await page.pressKey('Tab', 'Tab', 9, shift ? 8 : 0);
    }
    assert.equal(await page.evaluate('document.activeElement?.dataset?.focusId'), focusId);
  };
  const assertFocusSurvivesRerender = async (focusId, probeName) => {
    writeRepoFile(fixtures.repoA, probeName, 'probe\n');
    await page.waitFor(
      `Boolean(document.querySelector('[data-testid="change-file-unstaged"][data-file-path="${probeName}"]'))`,
      { description: `re-render while ${focusId} has focus` },
    );
    assert.deepEqual(await page.evaluate(`(() => ({
      focusId: document.activeElement?.dataset?.focusId ?? null,
      focusVisible: Boolean(document.activeElement?.matches?.(':focus-visible')),
    }))()`), { focusId, focusVisible: true });
  };
  await tabUntilFocused('file-act:unstaged:stage:README.md');
  await assertFocusSurvivesRerender('file-act:unstaged:stage:README.md', 'focus-probe-row.txt');
  await tabUntilFocused('group:unstaged', { shift: true });
  await tabUntilFocused('group-act:unstaged:stageAll');
  await assertFocusSurvivesRerender('group-act:unstaged:stageAll', 'focus-probe-header.txt');
  for (const probeName of ['focus-probe-row.txt', 'focus-probe-header.txt']) {
    fs.rmSync(path.join(fixtures.repoA, probeName), { force: true });
  }
  await page.waitFor(
    '!document.querySelector(\'[data-testid="change-file-unstaged"][data-file-path^="focus-probe-"]\')',
    { description: 'focus probe files removed' },
  );

  // 分批快速写入 225 个文件（规避单次同步写入顶满 libuv 4KB 缓冲导致内核合并）：高频写入只推迟刷新，不再暂停监听
  const burstDir = path.join(fixtures.repoA, 'tmp-burst');
  fs.mkdirSync(burstDir, { recursive: true });
  for (let batch = 0; batch < 15; batch += 1) {
    for (let i = 0; i < 15; i += 1) {
      fs.writeFileSync(path.join(burstDir, `f-${batch}-${i}.txt`), `burst-${batch}-${i}\n`, 'utf8');
    }
    await sleep(20);
  }
  await page.waitFor(
    'Boolean(document.querySelector(\'[data-testid="change-file-unstaged"][data-file-path="tmp-burst/"]\'))',
    { description: 'burst-written folder listed by automatic refresh' },
  );
  assert.equal(
    await page.evaluate('Boolean(document.querySelector("[data-testid=watch-degraded-banner]"))'),
    false,
    '高频写入不得暂停自动监听',
  );
  fs.rmSync(burstDir, { recursive: true, force: true });
  await page.waitFor(
    '!document.querySelector(\'[data-testid="change-file-unstaged"][data-file-path="tmp-burst/"]\')',
    { description: 'removed folder disappears by automatic refresh' },
  );

  // 工作区变更超过 5000 条：列表只保留前 5000 条，顶部提示带尾部刷新按钮；长列表只渲染可视区附近的行
  const bulkFiles = Array.from({ length: 5_050 }, (_, i) => path.join(fixtures.repoA, `bulk-${String(i).padStart(5, '0')}.txt`));
  for (const filePath of bulkFiles) {
    fs.writeFileSync(filePath, 'bulk\n', 'utf8');
  }
  await page.waitFor(
    'Boolean(document.querySelector("[data-testid=watch-degraded-banner]") && document.querySelector("[data-testid=watch-degraded-refresh-btn]"))',
    { description: 'too-many-changes banner and trailing refresh button visible', timeoutMs: 30_000 },
  );
  const bannerLayout = await page.evaluate(`(() => {
    const banner = document.querySelector('[data-testid="watch-degraded-banner"]');
    const text = banner.querySelector('.gw-banner-text');
    const btn = banner.querySelector('[data-testid="watch-degraded-refresh-btn"]');
    const br = banner.getBoundingClientRect();
    const tr = text.getBoundingClientRect();
    const btnR = btn.getBoundingClientRect();
    return {
      text: text.textContent ?? '',
      btnText: btn.textContent?.trim() ?? '',
      isTrailing: btnR.left >= tr.right - 1,
      withinViewport: btnR.right <= window.innerWidth + 0.5 && br.right <= window.innerWidth + 0.5,
    };
  })()`);
  assert.match(bannerLayout.text, /5,000/, '提示应说明只显示前 5000 条');
  assert.equal(bannerLayout.btnText, '刷新');
  assert.equal(bannerLayout.isTrailing, true, '刷新按钮应位于警示条尾部');
  assert.equal(bannerLayout.withinViewport, true, '警示条与刷新按钮不得横向溢出');

  const virtualList = await page.evaluate(`(() => {
    const badges = [...document.querySelectorAll('[data-testid="changes-groups"] .gw-count-badge')];
    const unstagedGroup = document.querySelector('[data-testid="changes-group-unstaged"]');
    return {
      totalCount: badges.reduce((sum, el) => sum + Number(el.textContent), 0),
      unstagedCount: Number(unstagedGroup.querySelector('.gw-count-badge').textContent),
      renderedRows: document.querySelectorAll('[data-testid^="change-file-"]').length,
    };
  })()`);
  assert.equal(virtualList.totalCount, 5000, '各分组计数之和应为截断后的 5000 条');
  assert.ok(virtualList.renderedRows < 200, `长列表只应渲染可视区附近的行，实际渲染 ${virtualList.renderedRows} 行`);
  await page.evaluate('(() => { const el = document.querySelector("[data-testid=changes-groups]"); el.scrollTop = el.scrollHeight; })()');
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="change-file-unstaged"][data-focus-index="${virtualList.unstagedCount - 1}"]'))`,
    { description: 'scrolling to the bottom renders the last unstaged row' },
  );

  // 尾部刷新按钮发起一次强制快照；变更仍超过上限时提示条保留
  const snapshotsBeforeBannerClick = await page.evaluate(snapshotCount);
  await page.clickSelector('[data-testid="watch-degraded-refresh-btn"]');
  await page.waitFor(`${snapshotCount} > ${snapshotsBeforeBannerClick}`, {
    description: 'trailing refresh button triggers a snapshot',
    timeoutMs: 15_000,
  });
  await page.evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  assert.equal(
    await page.evaluate('Boolean(document.querySelector("[data-testid=watch-degraded-banner]"))'),
    true,
    '变更仍超过 5000 条时刷新后提示条应保留',
  );

  // 删除后变更回落到上限以下，提示条消失。此前排队的刷新可能在删除期间完成并自动恢复，提示条仍在时再点一次刷新
  for (const filePath of bulkFiles) {
    fs.rmSync(filePath, { force: true });
  }
  await page.evaluate('document.querySelector("[data-testid=watch-degraded-refresh-btn]")?.click()');
  await page.waitFor(
    'document.getElementById("global-banners").classList.contains("hidden") && !document.querySelector("[data-testid=watch-degraded-banner]")',
    { description: 'banner cleared once changes drop below the limit', timeoutMs: 15_000 },
  );

  // 在 600 个文件的长列表（超过 500 行只渲染可视区附近）上验证滚动位置、键盘暂存与焦点交接。
  // 和上面的「变更过多」分开：这里的暂存与取消暂存会触发自动刷新，不能干扰提示条与刷新按钮的断言
  const vlistFiles = Array.from({ length: 600 }, (_, i) => path.join(fixtures.repoA, `vlist-${String(i).padStart(4, '0')}.txt`));
  for (const filePath of vlistFiles) {
    fs.writeFileSync(filePath, 'vlist\n', 'utf8');
  }
  const unstagedCountExpr = 'Number(document.querySelector(\'[data-testid="changes-group-unstaged"] .gw-count-badge\')?.textContent ?? 0)';
  await page.waitFor(`${unstagedCountExpr} >= 600`, { description: 'long list of 600 files rendered', timeoutMs: 20_000 });

  // 长列表滚到中部后刷新：滚动位置与首个可见行不变
  const nextFrames = 'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))';
  const groupsScrollState = `(() => {
    const el = document.querySelector('[data-testid="changes-groups"]');
    const top = el.getBoundingClientRect().top;
    const firstRow = [...el.querySelectorAll('[data-testid="change-file-unstaged"]')].find((row) => row.getBoundingClientRect().top >= top);
    return { scrollTop: el.scrollTop, firstVisiblePath: firstRow?.dataset.filePath ?? null };
  })()`;
  await page.evaluate('(() => { document.querySelector("[data-testid=changes-groups]").scrollTop = 6000; })()');
  await page.evaluate(nextFrames);
  const scrollBeforeRefresh = await page.evaluate(groupsScrollState);
  // 给当前列表元素打标记，标记消失说明列表已整体重建
  await page.evaluate('(() => { document.querySelector(\'[data-focus-id="list:unstaged"]\').dataset.beforeRefresh = "1"; })()');
  await page.clickSelector('[data-testid="graph-refresh-btn"]');
  await page.waitFor(
    '!document.querySelector(\'[data-focus-id="list:unstaged"]\')?.dataset.beforeRefresh',
    { description: 'manual refresh rebuilds the long list' },
  );
  await page.evaluate(nextFrames);
  assert.deepEqual(await page.evaluate(groupsScrollState), scrollBeforeRefresh, '重渲染后长列表的滚动位置不得跳回顶部');

  // 键盘暂存可视区最后一行：焦点落到顶替该位置的下一行，仍是键盘焦点且完整可见，列表不跳回顶部
  const stageTarget = await page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="changes-groups"]');
    const box = el.getBoundingClientRect();
    const row = [...el.querySelectorAll('[data-testid="change-file-unstaged"]')].filter((item) => item.getBoundingClientRect().bottom <= box.bottom).at(-1);
    row.focus();
    return { index: row.dataset.focusIndex, path: row.dataset.filePath };
  })()`);
  for (let step = 0; step < 5; step += 1) {
    await page.pressKey('Tab', 'Tab', 9);
    if (await page.evaluate(`document.activeElement?.dataset?.focusId === ${JSON.stringify(`file-act:unstaged:stage:${stageTarget.path}`)}`)) break;
  }
  assert.equal(
    await page.evaluate('document.activeElement?.dataset?.focusId'),
    `file-act:unstaged:stage:${stageTarget.path}`,
    'Tab 应停在该行的暂存按钮上',
  );
  // 测试桩只发 rawKeyDown 不发字符事件，Enter 不会触发按钮；空格在 keyup 时触发
  await page.pressKey(' ', 'Space', 32);
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="change-file-staged"][data-file-path=${JSON.stringify(stageTarget.path)}]'))`,
    { description: 'keyboard stage moves the row into the staged group' },
  );
  await page.evaluate(nextFrames);
  const focusAfterStage = await page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="changes-groups"]');
    const active = document.activeElement;
    const box = el.getBoundingClientRect();
    const rect = active.getBoundingClientRect();
    return {
      group: active.dataset.focusGroup ?? null,
      index: active.dataset.focusIndex ?? null,
      focusVisible: active.matches(':focus-visible'),
      // 滚动位置可能是小数像素，留 1px 容差
      fullyVisible: rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1,
      nearPreviousScroll: el.scrollTop > 4000,
    };
  })()`);
  assert.deepEqual(focusAfterStage, {
    group: 'unstaged',
    index: stageTarget.index,
    focusVisible: true,
    fullyVisible: true,
    nearPreviousScroll: true,
  });

  // 带焦点的行滚出渲染窗口后焦点留在列表上；下一次 Tab 进入可视区第一行，列表不跳动
  await page.evaluate('(() => { document.querySelector("[data-testid=changes-groups]").scrollTop = 2000; })()');
  await page.evaluate(nextFrames);
  assert.equal(await page.evaluate('document.activeElement?.dataset?.focusId ?? document.activeElement?.tagName'), 'list:unstaged');
  await page.pressKey('Tab', 'Tab', 9);
  await page.evaluate(nextFrames);
  const focusAfterListTab = await page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="changes-groups"]');
    const box = el.getBoundingClientRect();
    const rect = document.activeElement.getBoundingClientRect();
    return {
      group: document.activeElement.dataset.focusGroup ?? null,
      fullyVisible: rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1,
      scrollTop: el.scrollTop,
    };
  })()`);
  assert.deepEqual(focusAfterListTab, { group: 'unstaged', fullyVisible: true, scrollTop: 2000 });
  await execGit(['reset', '-q', '--', stageTarget.path], fixtures.repoA);
  for (const filePath of vlistFiles) {
    fs.rmSync(filePath, { force: true });
  }
  await page.waitFor(`${unstagedCountExpr} < 100`, { description: 'long list files removed', timeoutMs: 20_000 });

  const sceneAErrors = page.getErrors();
  assert.deepEqual(sceneAErrors.consoleErrors, [], `Scenario A had console errors: ${sceneAErrors.consoleErrors.join('; ')}`);
  assert.deepEqual(sceneAErrors.pageErrors, [], `Scenario A had page errors: ${sceneAErrors.pageErrors.join('; ')}`);
  await page.close();
});

test('M5 端到端浏览器回归（场景 B：Opaque srcdoc iframe + theme-change / workspace-change + 320–560px 窄幅与双主题截图）', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm5-e2e-scene-b-'));
  const customScreenshotDir = process.env.AG_E2E_SCREENSHOT_DIR?.trim();
  const screenshotDir = customScreenshotDir || path.join(tempRoot, 'screenshots');

  const fixtures = await setupRealGitFixtures(tempRoot);
  const backendServer = await spawnPanelServer({
    workspacePaths: [fixtures.repoA],
    preferencesDir: path.join(tempRoot, 'prefs-iframe'),
  });

  // 构建宿主页代理服务器：提供父页 <iframe sandbox="allow-scripts" srcdoc="...">（含 <base href="...">），
  // 并将 opaque origin ('null') 对静态 ESM 模块与 /api/* 的请求代理到真实 main.mjs 服务。
  let hostProxyUrl = '';
  const hostProxyServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', hostProxyUrl || 'http://127.0.0.1');

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return;
    }

    if (reqUrl.pathname === '/host.html') {
      const rawHtml = await (await fetch(`${backendServer.url}/`)).text();
      const srcdocHtml = rawHtml
        .replace('<head>', `<head>\n  <base href="${hostProxyUrl}/" />`)
        .replace('/preload.js', '/preload.js?sdk=1');
      const escapedSrcdoc = srcdocHtml
        .replaceAll('&', '&amp;')
        .replaceAll('"', '&quot;');

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>Antigravity Auxiliary Pane Sandbox Host</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    iframe { display: block; width: 100%; height: 100vh; border: 0; }
  </style>
</head>
<body>
  <iframe id="sidecar-frame" sandbox="allow-scripts" srcdoc="${escapedSrcdoc}"></iframe>
</body>
</html>`);
      return;
    }

    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const bodyBuffer = Buffer.concat(chunks);

    // 浏览器中止长轮询时同步中止上游请求，避免代理在后端关闭后抛出未处理的 fetch 异常
    const upstreamAbort = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) upstreamAbort.abort();
    });

    let upstreamRes;
    let payloadBuf;
    try {
      upstreamRes = await fetch(`${backendServer.url}${reqUrl.pathname}${reqUrl.search}`, {
        method: req.method,
        headers: {
          Origin: backendServer.url,
          ...(req.headers['content-type'] ? { 'Content-Type': String(req.headers['content-type']) } : {}),
        },
        body: req.method === 'POST' ? bodyBuffer : undefined,
        signal: upstreamAbort.signal,
      });
      payloadBuf = Buffer.from(await upstreamRes.arrayBuffer());
    } catch {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(502, { 'Access-Control-Allow-Origin': '*' });
        res.end();
      }
      return;
    }
    if (res.destroyed) {
      return;
    }
    const isApiRequest = reqUrl.pathname.startsWith('/api/');
    const responseHeaders = {
      'Content-Type': upstreamRes.headers.get('content-type') || 'application/octet-stream',
      'Cache-Control': upstreamRes.headers.get('cache-control') || 'no-store',
    };
    // 仅对跨源 srcdoc 代理的 /api/* 附带 CORS；静态资源与真实 SidecarApp 一致不发 ACAO，
    // 确保前端通过 classic script（no-cors）加载，若误退回 type="module" 将立即暴露 CORS 拦截导致白屏。
    if (isApiRequest) {
      responseHeaders['Access-Control-Allow-Origin'] = '*';
      responseHeaders['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
      responseHeaders['Access-Control-Allow-Headers'] = 'Content-Type';
    }
    res.writeHead(upstreamRes.status, responseHeaders);
    res.end(payloadBuf);
  });

  await new Promise((resolve) => {
    hostProxyServer.listen(0, '127.0.0.1', () => resolve());
  });
  hostProxyUrl = `http://127.0.0.1:${hostProxyServer.address().port}`;

  const browser = await launchHeadlessBrowser({ width: 420, height: 760 });

  t.after(async () => {
    await browser.close();
    hostProxyServer.closeAllConnections?.();
    await new Promise((resolve) => hostProxyServer.close(() => resolve()));
    await backendServer.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const page = await browser.newPage({ width: 420, height: 760 });
  await page.navigate(`${hostProxyUrl}/host.html`);
  const iframeSessionId = await page.waitForIframeSession('about:srcdoc');

  // 确认真实处于 opaque origin (sandbox="allow-scripts" 无 allow-same-origin) 与模拟 SDK 就绪
  await page.waitFor(
    '!document.getElementById("dual-pane")?.classList.contains("hidden") && document.querySelectorAll("[data-testid=commit-row]").length >= 10',
    { sessionId: iframeSessionId, description: 'opaque iframe initial render' },
  );

  const sandboxMeta = await page.evaluate(
    `(() => {
      let localStorageBlocked = false;
      try {
        window.localStorage.setItem('probe', '1');
      } catch (_err) {
        localStorageBlocked = true;
      }
      return {
        origin: window.origin,
        href: window.location.href,
        hasSidecar: typeof window.sidecar === 'object',
        localStorageBlocked,
      };
    })()`,
    { sessionId: iframeSessionId },
  );
  assert.deepEqual(sandboxMeta, {
    origin: 'null',
    href: 'about:srcdoc',
    hasSidecar: true,
    localStorageBlocked: true,
  });

  // 文件类型图标在 opaque srcdoc iframe 中经 <base href> 解析并真实加载
  await page.waitFor(
    '(() => { const icons = [...document.querySelectorAll("img.gw-file-icon")]; return icons.length > 0 && icons.every((img) => img.complete && img.naturalWidth > 0); })()',
    { sessionId: iframeSessionId, description: 'file type icons load inside opaque iframe' },
  );

  // 通过 postMessage 测试 theme-change 切换到暗色主题（含低对比度 --error 验证 WCAG 4.5:1 校正）并截图
  await page.evaluate(`(() => {
    const frame = document.getElementById('sidecar-frame');
    frame.contentWindow.postMessage({
      type: 'theme-change',
      payload: {
        cssVariables: {
          '--background': '#18181a',
          '--card': '#202024',
          '--secondary': '#2a2a2f',
          '--muted': '#232328',
          '--accent': '#2f3136',
          '--foreground': '#e4e4e7',
          '--muted-foreground': '#a1a1aa',
          '--placeholder': '#71717a',
          '--border': 'rgba(228, 228, 231, 0.14)',
          '--primary': '#3794ff',
          '--primary-foreground': '#ffffff',
          '--error': '#882222',
          '--ring': 'rgba(55, 148, 255, 0.72)',
          '--font-family': '"Segoe UI"',
          '--editor-font-family': '"Cascadia Mono"'
        }
      }
    }, '*');
  })()`);
  await page.waitFor(
    'document.documentElement.dataset.theme === "dark" && getComputedStyle(document.documentElement).colorScheme === "dark"',
    { sessionId: iframeSessionId, description: 'theme-change dark sync' },
  );
  // 展开 Merge 提交并固定第 2 行悬浮详情卡，保存暗色截图 1
  await page.evaluate(
    `document.querySelector('[data-testid="commit-row"][data-commit-sha="${fixtures.mergeSha}"]').click()`,
    { sessionId: iframeSessionId },
  );
  await page.waitFor(
    'document.querySelectorAll("[data-testid=commit-file-row]").length >= 3',
    { sessionId: iframeSessionId, description: 'expand merge commit in iframe for screenshot' },
  );
  const darkScreenshotPath = path.join(screenshotDir, 'm5-dark-aux-pane.png');
  await page.captureScreenshot(darkScreenshotPath);

  // 通过 postMessage 测试 theme-change 切换到亮色主题并打开悬浮详情卡保存亮色截图 2
  await page.evaluate(`(() => {
    const frame = document.getElementById('sidecar-frame');
    frame.contentWindow.postMessage({
      type: 'theme-change',
      payload: {
        cssVariables: {
          '--background': '#f7f7f8',
          '--card': '#ffffff',
          '--secondary': '#e6e7e9',
          '--muted': '#eff0f1',
          '--accent': '#e4e7ec',
          '--foreground': '#1d1f21',
          '--muted-foreground': '#5d676f',
          '--placeholder': '#8c959d',
          '--border': 'rgba(29, 31, 33, 0.12)',
          '--primary': '#0969da',
          '--primary-foreground': '#ffffff',
          '--error': '#cf222e',
          '--ring': 'rgba(9, 105, 218, 0.72)'
        }
      }
    }, '*');
  })()`);
  await page.waitFor(
    'document.documentElement.dataset.theme === "light" && getComputedStyle(document.documentElement).colorScheme === "light"',
    { sessionId: iframeSessionId, description: 'theme-change light sync' },
  );
  await page.evaluate(
    'document.querySelectorAll("[data-testid=commit-row]")[1].querySelector("[data-testid=commit-detail-btn]").click()',
    { sessionId: iframeSessionId },
  );
  await page.waitFor(
    '!document.querySelector("[data-testid=commit-popover]").classList.contains("hidden") && !document.querySelector("[data-testid=commit-popover]").textContent.includes("正在加载")',
    { sessionId: iframeSessionId, description: 'popover visible in light theme' },
  );
  const lightScreenshotPath = path.join(screenshotDir, 'm5-light-popover.png');
  await page.captureScreenshot(lightScreenshotPath);
  await page.evaluate(
    'document.querySelectorAll("[data-testid=commit-row]")[1].querySelector("[data-testid=commit-detail-btn]").click()',
    { sessionId: iframeSessionId },
  );

  // 同一仓库的各个 Worktree 共用仓库 id：切换 Worktree 后点击提交里的文件，必须打开当前 Worktree 下的文件，不能沿用切换前缓存的链接
  const linkedWorktree = path.join(tempRoot, 'repoA-linked');
  await execGit(['worktree', 'add', '--detach', linkedWorktree, 'HEAD'], fixtures.repoA);
  const headSha = await execGit(['rev-parse', 'HEAD'], fixtures.repoA);
  const changelogRowSelector = JSON.stringify(
    `[data-testid="commit-files"][data-commit-sha="${headSha}"] [data-testid="commit-file-row"][data-file-path="CHANGELOG.md"]`,
  );
  const openChangelogFromHeadCommit = async (description) => {
    await page.evaluate(`(() => {
      const row = document.querySelector('[data-testid="commit-row"][data-commit-sha="${headSha}"]');
      if (row.getAttribute('aria-expanded') !== 'true') row.click();
    })()`, { sessionId: iframeSessionId });
    await page.waitFor(`Boolean(document.querySelector(${changelogRowSelector}))`, { sessionId: iframeSessionId, description });
    return page.evaluate(`(() => {
      document.querySelector(${changelogRowSelector}).click();
      return window.__mockSidecarCalls.at(-1).payload.uri;
    })()`, { sessionId: iframeSessionId });
  };
  assert.match(await openChangelogFromHeadCommit('HEAD commit files in repoA'), /\/repoA\/CHANGELOG\.md$/);

  // 切换 Worktree 后更改列表与图表都回到顶部，原键盘焦点随之释放。两边各写 60 个未跟踪文件让更改列表能滚动，缩小视口让图表也能滚动。
  // 两边文件名不同：焦点停在 repoA 独有的行上时，不能按行号还原到新列表里把列表又滚下去
  const probeCount = 60;
  const probeNamesIn = (tag) => Array.from({ length: probeCount }, (_, i) => `scroll-probe-${tag}-${String(i).padStart(3, '0')}.txt`);
  const probeDirs = [[fixtures.repoA, probeNamesIn('a')], [linkedWorktree, probeNamesIn('b')]];
  for (const [dir, names] of probeDirs) {
    for (const name of names) fs.writeFileSync(path.join(dir, name), 'probe\n');
  }
  const probeRowCount = (prefix) => `document.querySelectorAll('[data-testid="change-file-unstaged"][data-file-path^="scroll-probe-${prefix}"]').length`;
  await page.waitFor(`${probeRowCount('a-')} === ${probeCount}`, {
    sessionId: iframeSessionId,
    description: 'scroll probe files listed in repoA',
    timeoutMs: 20_000,
  });
  await page.setViewport(420, 420);
  // 键盘事件发给获得焦点的 frame；iframe 没有焦点时，在它里面调用 focus() 也不生效
  await page.evaluate('document.getElementById("sidecar-frame").focus()');
  const viewState = `({
    changes: document.querySelector('[data-testid="changes-groups"]').scrollTop,
    graph: document.querySelector('[data-testid="section-graph-body"]').scrollTop,
    graphScrollable: (() => {
      const graph = document.querySelector('[data-testid="section-graph-body"]');
      return graph.scrollHeight > graph.clientHeight;
    })(),
    focusInLists: Boolean(document.activeElement?.closest('[data-testid="changes-groups"], [data-testid="section-graph-body"]')),
  })`;
  const switchWorkspaceTo = async (worktreePath, description, readyExpression) => {
    await page.evaluate(`(() => {
      document.getElementById('sidecar-frame').contentWindow.postMessage({
        type: 'workspace-change',
        payload: { workspaceUris: [${JSON.stringify(toFileUri(worktreePath))}] }
      }, '*');
    })()`);
    await page.waitFor(readyExpression, { sessionId: iframeSessionId, description, timeoutMs: 20_000 });
    await page.evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))', { sessionId: iframeSessionId });
  };

  // 第一次切换（repoA → linked）：键盘焦点在更改列表里 repoA 独有的行上，提交说明输入框里有未提交的文字
  await page.evaluate(`(() => {
    const input = document.querySelector('[data-testid="commit-message-input"]');
    input.value = 'wip: 只属于 repoA 的说明';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`, { sessionId: iframeSessionId });
  const scrolledBeforeSwitch = await page.evaluate(`(() => {
    const changes = document.querySelector('[data-testid="changes-groups"]');
    changes.scrollTop = 600;
    const graph = document.querySelector('[data-testid="section-graph-body"]');
    graph.scrollTop = graph.scrollHeight;
    const top = changes.getBoundingClientRect().top;
    [...changes.querySelectorAll('[data-file-path^="scroll-probe-a-"]')].find((row) => row.getBoundingClientRect().top >= top).focus();
    return ${viewState};
  })()`, { sessionId: iframeSessionId });
  assert.ok(
    scrolledBeforeSwitch.changes === 600 && scrolledBeforeSwitch.graph > 0,
    `切换前两个列表都应已滚动：${JSON.stringify(scrolledBeforeSwitch)}`,
  );
  await page.pressKey('Tab', 'Tab', 9);
  assert.equal(
    await page.evaluate('document.activeElement.closest("[data-file-path]")?.dataset.filePath.startsWith("scroll-probe-a-") && document.activeElement.matches(":focus-visible")', { sessionId: iframeSessionId }),
    true,
    '切换前键盘焦点应在 repoA 独有的文件行上',
  );
  await switchWorkspaceTo(
    linkedWorktree,
    'workspace-change to linked worktree of repoA',
    `Boolean(document.querySelector("[data-testid=banner-detached]")) && ${probeRowCount('b-')} === ${probeCount}`,
  );
  assert.deepEqual(
    await page.evaluate(viewState, { sessionId: iframeSessionId }),
    { changes: 0, graph: 0, graphScrollable: true, focusInLists: false },
  );
  assert.equal(
    await page.evaluate('document.querySelector(\'[data-testid="commit-message-input"]\').value', { sessionId: iframeSessionId }),
    '',
    '切换 Worktree 后提交说明输入框应为空',
  );
  assert.match(await openChangelogFromHeadCommit('HEAD commit files in linked worktree'), /\/repoA-linked\/CHANGELOG\.md$/);

  // 第二次切换（linked → repoA）：键盘焦点在图表底部一行的详情按钮上。两个 Worktree 的提交相同，不释放焦点会按 sha 还原到这一行
  await page.evaluate(`(() => {
    const graph = document.querySelector('[data-testid="section-graph-body"]');
    graph.scrollTop = graph.scrollHeight;
    const box = graph.getBoundingClientRect();
    [...graph.querySelectorAll('[data-testid="commit-row"]')].filter((row) => row.getBoundingClientRect().bottom <= box.bottom).at(-1).focus();
  })()`, { sessionId: iframeSessionId });
  await page.pressKey('Tab', 'Tab', 9);
  const graphFocusBefore = await page.evaluate(`({
    graph: document.querySelector('[data-testid="section-graph-body"]').scrollTop,
    focusId: document.activeElement?.dataset?.focusId ?? null,
    focusVisible: document.activeElement.matches(':focus-visible'),
  })`, { sessionId: iframeSessionId });
  assert.ok(
    graphFocusBefore.graph > 0 && graphFocusBefore.focusId?.startsWith('commit-detail:') && graphFocusBefore.focusVisible,
    `切换前键盘焦点应在图表底部提交行的详情按钮上：${JSON.stringify(graphFocusBefore)}`,
  );
  await switchWorkspaceTo(
    fixtures.repoA,
    'workspace-change back to repoA',
    `!document.querySelector("[data-testid=banner-detached]") && ${probeRowCount('a-')} === ${probeCount}`,
  );
  assert.deepEqual(
    await page.evaluate(viewState, { sessionId: iframeSessionId }),
    { changes: 0, graph: 0, graphScrollable: true, focusInLists: false },
  );

  await page.setViewport(420, 760);
  for (const [dir, names] of probeDirs) {
    for (const name of names) fs.rmSync(path.join(dir, name), { force: true });
  }
  await page.waitFor(`${probeRowCount('')} === 0`, {
    sessionId: iframeSessionId,
    description: 'scroll probe files removed',
    timeoutMs: 20_000,
  });

  // 通过 postMessage 测试 workspace-change 动态切换：单仓 repoB -> 非 Git 空态 -> 双仓 (repoA + repoB)
  await page.evaluate(`(() => {
    const frame = document.getElementById('sidecar-frame');
    frame.contentWindow.postMessage({
      type: 'workspace-change',
      payload: { workspaceUris: [${JSON.stringify(toFileUri(fixtures.repoB))}] }
    }, '*');
  })()`);
  await page.waitFor(
    'document.body.innerText.includes("第二个仓库初始提交") && document.querySelectorAll("[data-testid=repo-row]").length === 1',
    { sessionId: iframeSessionId, description: 'workspace-change to repoB' },
  );

  await page.evaluate(`(() => {
    const frame = document.getElementById('sidecar-frame');
    frame.contentWindow.postMessage({
      type: 'workspace-change',
      payload: { workspaceUris: [${JSON.stringify(toFileUri(fixtures.nonGitDir))}] }
    }, '*');
  })()`);
  await page.waitFor(
    '!document.getElementById("empty-state").classList.contains("hidden") && document.getElementById("dual-pane").classList.contains("hidden") && document.querySelector("[data-testid=section-repos]").classList.contains("hidden")',
    { sessionId: iframeSessionId, description: 'workspace-change to non-git empty state' },
  );

  await page.evaluate(`(() => {
    const frame = document.getElementById('sidecar-frame');
    frame.contentWindow.postMessage({
      type: 'workspace-change',
      payload: { workspaceUris: [${JSON.stringify(toFileUri(fixtures.repoA))}, ${JSON.stringify(toFileUri(fixtures.repoB))}] }
    }, '*');
  })()`);
  await page.waitFor(
    '!document.querySelector("[data-testid=section-repos]").classList.contains("hidden") && document.querySelectorAll("[data-testid=repo-row]").length === 2',
    { sessionId: iframeSessionId, description: 'workspace-change to multi-repo' },
  );

  // 模拟宿主 window.sidecar.fetch 对 /api/events/wait 抛出外部 AbortError（非面板主动取消）：
  // 面板长轮询必须自动退避重连，随后磁盘修改的文件仍须自动出现在变更列表中（无需手动刷新）
  await page.evaluate(
    `(() => {
      const origFetch = window.sidecar.fetch.bind(window.sidecar);
      let injectedAbort = false;
      window.sidecar.fetch = (url, options) => {
        if (!injectedAbort && typeof url === 'string' && url.includes('/api/events/wait')) {
          injectedAbort = true;
          return Promise.reject(new DOMException('Simulated host proxy abort', 'AbortError'));
        }
        return origFetch(url, options);
      };
    })()`,
    { sessionId: iframeSessionId },
  );
  // 触发一次普通文件写入让当前挂起中的 waitEvents 结束并进入注入外部 AbortError 的下一轮，随后写入第二个文件验证自动恢复
  fs.writeFileSync(path.join(fixtures.repoA, 'abort-probe-1.txt'), 'probe1\n');
  await page.waitFor(
    'document.body.innerText.includes("abort-probe-1.txt")',
    { sessionId: iframeSessionId, timeoutMs: 8000, description: 'first probe file synced' },
  );
  // 下一轮 waitEvents 会收到外部 AbortError；退避重连（1.2s）后再写入第二个文件，仍须自动同步出现
  await sleep(300);
  fs.writeFileSync(path.join(fixtures.repoA, 'abort-recovery-2.txt'), 'probe2\n');
  await page.waitFor(
    'document.body.innerText.includes("abort-recovery-2.txt")',
    { sessionId: iframeSessionId, timeoutMs: 10000, description: 'second file auto-synced after external AbortError' },
  );
  fs.rmSync(path.join(fixtures.repoA, 'abort-probe-1.txt'), { force: true });
  fs.rmSync(path.join(fixtures.repoA, 'abort-recovery-2.txt'), { force: true });
  await page.waitFor(
    '!document.body.innerText.includes("abort-recovery-2.txt")',
    { sessionId: iframeSessionId, timeoutMs: 8000, description: 'probe files removed from changes list' },
  );

  // 依次在 320px、360px、420px、560px 宽度下验证零横向溢出与主要元素边界无越界
  for (const width of [320, 360, 420, 560]) {
    await page.setViewport(width, 720);
    await page.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))', {
      sessionId: iframeSessionId,
    });
    const layoutMetrics = await page.evaluate(
      `(() => {
        const docEl = document.documentElement;
        const appPane = document.getElementById('app');
        const selectors = [
          '[data-testid="repo-row"]',
          '.gw-repo-status-item',
          '[data-testid="changes-section-header"]',
          '[data-testid="commit-message-input"]',
          '[data-testid="commit-primary-btn"]',
          '[data-testid="graph-section-header"]',
          '[data-testid="graph-toolbar-actions"]',
          '[data-testid="change-file-unstaged"]',
          '[data-testid="commit-row"]',
        ];
        const outOfBounds = [];
        for (const sel of selectors) {
          for (const el of document.querySelectorAll(sel)) {
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 && rect.height === 0) continue;
            if (rect.left < -0.5 || rect.right > window.innerWidth + 0.5) {
              outOfBounds.push({ sel, left: rect.left, right: rect.right, innerWidth: window.innerWidth });
            }
          }
        }
        return {
          docScrollWidth: docEl.scrollWidth,
          docClientWidth: docEl.clientWidth,
          bodyScrollWidth: document.body.scrollWidth,
          bodyClientWidth: document.body.clientWidth,
          paneScrollWidth: appPane.scrollWidth,
          paneClientWidth: appPane.clientWidth,
          outOfBounds,
        };
      })()`,
      { sessionId: iframeSessionId },
    );

    assert.ok(
      layoutMetrics.docScrollWidth <= layoutMetrics.docClientWidth,
      `${width}px 宽度下 documentElement 横向溢出: ${layoutMetrics.docScrollWidth} > ${layoutMetrics.docClientWidth}`,
    );
    assert.ok(
      layoutMetrics.bodyScrollWidth <= layoutMetrics.bodyClientWidth,
      `${width}px 宽度下 body 横向溢出: ${layoutMetrics.bodyScrollWidth} > ${layoutMetrics.bodyClientWidth}`,
    );
    assert.ok(
      layoutMetrics.paneScrollWidth <= layoutMetrics.paneClientWidth,
      `${width}px 宽度下 #app 横向溢出: ${layoutMetrics.paneScrollWidth} > ${layoutMetrics.paneClientWidth}`,
    );
    assert.deepEqual(layoutMetrics.outOfBounds, [], `${width}px 宽度下主要元素边界越界`);
  }

  assert.equal(fs.existsSync(darkScreenshotPath), true);
  assert.equal(fs.existsSync(lightScreenshotPath), true);

  const sceneBErrors = page.getErrors();
  assert.deepEqual(sceneBErrors.consoleErrors, [], `Scenario B had console errors: ${sceneBErrors.consoleErrors.join('; ')}`);
  assert.deepEqual(sceneBErrors.pageErrors, [], `Scenario B had page errors: ${sceneBErrors.pageErrors.join('; ')}`);
  await page.close();
});

test('M5 端到端浏览器回归（场景 C：首屏、切仓与切回窗口自动静默 fetch 检测远端更新，不亮进度条且冷却期内不重复）', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm5-e2e-scene-c-'));
  const browser = await launchHeadlessBrowser({ width: 460, height: 760 });

  const createRemoteAndPair = async (name, { attachRemoteInitially = true } = {}) => {
    const remoteBare = path.join(tempRoot, `${name}-remote.git`);
    const upstreamClone = path.join(tempRoot, `${name}-upstream`);
    const localRepo = path.join(tempRoot, name);

    fs.mkdirSync(remoteBare, { recursive: true });
    await execGit(['init', '--bare', '-b', 'main'], remoteBare);

    await initConfiguredRepo(localRepo, 'main');
    await execGit(['remote', 'add', 'origin', remoteBare], localRepo);
    writeRepoFile(localRepo, 'README.md', `# ${name}\n`);
    await execGit(['add', '-A'], localRepo);
    await execGit(['commit', '-m', `${name}: initial commit`], localRepo);
    await execGit(['push', '-u', 'origin', 'main'], localRepo);

    await execGit(['clone', '-b', 'main', remoteBare, upstreamClone], tempRoot);
    await execGit(['config', 'user.name', 'Upstream Bot'], upstreamClone);
    await execGit(['config', 'user.email', 'bot@example.com'], upstreamClone);

    if (!attachRemoteInitially) {
      await execGit(['remote', 'remove', 'origin'], localRepo);
    }

    return { remoteBare, upstreamClone, localRepo };
  };

  const pushRemoteFile = async (upstreamClone, relPath, content, message) => {
    writeRepoFile(upstreamClone, relPath, content);
    await execGit(['add', '--', relPath], upstreamClone);
    await execGit(['commit', '-m', message], upstreamClone);
    await execGit(['push'], upstreamClone);
  };

  const pair1 = await createRemoteAndPair('repo1');
  const pair2 = await createRemoteAndPair('repo2');
  const pair3 = await createRemoteAndPair('repo3', { attachRemoteInitially: false });

  // 在启动面板之前，三个远端各自已有 1 个尚未被本地 fetch 的新提交
  await pushRemoteFile(pair1.upstreamClone, 'remote-1.txt', 'from remote 1\n', 'feat: remote1 advance');
  await pushRemoteFile(pair2.upstreamClone, 'remote-2.txt', 'from remote 2\n', 'feat: remote2 advance');
  await pushRemoteFile(pair3.upstreamClone, 'remote-3-a.txt', 'from remote 3a\n', 'feat: remote3 advance a');

  const server = await spawnPanelServer({
    workspacePaths: [pair1.localRepo, pair2.localRepo, pair3.localRepo],
    preferencesDir: path.join(tempRoot, 'prefs'),
  });

  t.after(async () => {
    await server.close();
    await browser.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const page = await browser.newPage({ width: 460, height: 760 });
  await page.navigate(server.url);

  // 1) 首屏打开即自动静默 fetch repo1，无需任何手动操作便显示 1↓ 0↑、「同步更改」与「传入的更改」
  const incomingRowSelector = '[data-testid="commit-row"][data-commit-sha="scm-graph-incoming-changes"]';
  const activeToastSelector = '[data-testid="toast-success"], [data-testid="toast-info"], [data-testid="toast-warning"], [data-testid="toast-error"]';
  await page.waitFor(
    `document.querySelector('[data-testid="repo-sync-btn"]')?.textContent === '1↓ 0↑'
      && document.querySelector('[data-testid="commit-primary-btn"]')?.dataset.actionState === 'sync'
      && Boolean(document.querySelector('${incomingRowSelector}'))`,
    { description: 'initial auto-fetch shows incoming remote updates for repo1', timeoutMs: 12_000 },
  );
  await page.clickSelector(incomingRowSelector);
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="commit-files"][data-commit-sha="scm-graph-incoming-changes"] [data-testid="commit-file-row"][data-file-path="remote-1.txt"]'))`,
    { description: 'incoming changes expand to show remote-1.txt' },
  );
  assert.equal(await page.evaluate(`document.querySelectorAll(${JSON.stringify(activeToastSelector)}).length`), 0);

  // 2) 切换到 repo2：切仓后自动静默 fetch repo2 并显示 1↓ 0↑ 与「传入的更改」
  await page.clickSelector('[data-testid="repo-row"]', { index: 1 });
  await page.waitFor(
    `document.body.innerText.includes('repo2: initial commit')
      && document.querySelector('[data-testid="repo-sync-btn"]')?.textContent === '1↓ 0↑'
      && Boolean(document.querySelector('${incomingRowSelector}'))`,
    { description: 'switching to repo2 auto-fetches its remote updates', timeoutMs: 12_000 },
  );

  // 3) 切换到初始无 remote 的 repo3，外部配置远端后切回窗口触发自动静默 fetch
  await page.clickSelector('[data-testid="repo-row"]', { index: 2 });
  await page.waitFor(
    `document.body.innerText.includes('repo3: initial commit') && !document.querySelector('[data-testid="repo-sync-btn"]')`,
    { description: 'switched to repo3 without remote' },
  );

  await execGit(['remote', 'add', 'origin', pair3.remoteBare], pair3.localRepo);
  await execGit(['config', 'branch.main.remote', 'origin'], pair3.localRepo);
  await execGit(['config', 'branch.main.merge', 'refs/heads/main'], pair3.localRepo);
  await page.waitFor('Boolean(document.querySelector(\'[data-testid="repo-sync-btn"]\'))', {
    description: 'watcher refreshed repo3 after remote added',
    timeoutMs: 10_000,
  });
  assert.equal(await page.evaluate(`Boolean(document.querySelector('${incomingRowSelector}'))`), false);

  // 监测进度条，验证切回窗口后台 fetch 绝不亮进度条
  await page.evaluate(`(() => {
    window.__gwAutoFetchProgressCount = 0;
    window.__gwAutoFetchObserver = new MutationObserver((records) => {
      for (const record of records) {
        if (record.target.classList.contains('is-active') && !record.oldValue.includes('is-active')) {
          window.__gwAutoFetchProgressCount += 1;
        }
      }
    });
    for (const bar of document.querySelectorAll('[data-testid="progress-bar"]')) {
      window.__gwAutoFetchObserver.observe(bar, { attributes: true, attributeFilter: ['class'], attributeOldValue: true });
    }
    let simulatedHidden = true;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => simulatedHidden });
    document.dispatchEvent(new Event('visibilitychange'));
    simulatedHidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
  })()`);

  await page.waitFor(
    `document.querySelector('[data-testid="repo-sync-btn"]')?.textContent === '1↓ 0↑'
      && Boolean(document.querySelector('${incomingRowSelector}'))`,
    { description: 'visibilitychange back to window auto-fetches repo3 updates', timeoutMs: 12_000 },
  );
  assert.equal(
    await page.evaluate('window.__gwAutoFetchObserver.disconnect(), window.__gwAutoFetchProgressCount'),
    0,
    '后台静默 fetch 与刷新不得点亮进度条',
  );

  // 4) 冷却期内远端再推 1 个提交并再次切回窗口：被后端冷却节流跳过，不重复执行 git fetch
  await pushRemoteFile(pair3.upstreamClone, 'remote-3-b.txt', 'from remote 3b\n', 'feat: remote3 advance b');
  const cooldownResult = await page.evaluate(`(async () => {
    const origFetch = window.fetch;
    let capturedAutoFetch = null;
    window.fetch = async (input, init) => {
      const res = await origFetch.call(window, input, init);
      if (new URL(String(input), location.href).pathname === '/api/remote/fetch') {
        const clone = res.clone();
        capturedAutoFetch = await clone.json();
      }
      return res;
    };
    window.dispatchEvent(new Event('focus'));
    for (let i = 0; i < 40 && !capturedAutoFetch; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    window.fetch = origFetch;
    return capturedAutoFetch;
  })()`);
  assert.equal(cooldownResult?.ok, true);
  assert.equal(cooldownResult?.data?.skipped, 'cooldown');
  assert.equal(await page.evaluate('document.querySelector(\'[data-testid="repo-sync-btn"]\')?.textContent'), '1↓ 0↑');

  // 5) 手动点击仓库行右侧同步按钮：真实拉下全部远端提交（含冷却后新推的第 2 个提交）
  await page.clickSelector('[data-testid="repo-sync-btn"]');
  await page.waitFor(
    `document.querySelector('[data-testid="repo-sync-btn"]')?.textContent === ''
      && document.querySelector('[data-testid="commit-primary-btn"]')?.dataset.actionState === 'clean-disabled'`,
    { description: 'manual sync pulls all remote commits and clears behind count', timeoutMs: 12_000 },
  );
  assert.equal(fs.existsSync(path.join(pair3.localRepo, 'remote-3-a.txt')), true);
  assert.equal(fs.existsSync(path.join(pair3.localRepo, 'remote-3-b.txt')), true);
  assert.equal(await page.evaluate(`document.querySelectorAll(${JSON.stringify(activeToastSelector)}).length`), 0);

  const sceneCErrors = page.getErrors();
  assert.deepEqual(sceneCErrors.consoleErrors, [], `Scenario C had console errors: ${sceneCErrors.consoleErrors.join('; ')}`);
  assert.deepEqual(sceneCErrors.pageErrors, [], `Scenario C had page errors: ${sceneCErrors.pageErrors.join('; ')}`);
  await page.close();
});

test('M5 端到端浏览器回归（场景 D：外部提交、部分提交与合并冲突后自动清除空提交说明校验提示）', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm5-e2e-scene-d-'));
  const repoDir = path.join(tempRoot, 'local-repo');
  const browser = await launchHeadlessBrowser({ width: 460, height: 760 });

  await initConfiguredRepo(repoDir, 'main');
  writeRepoFile(repoDir, 'a.txt', 'base\n');
  writeRepoFile(repoDir, 'b.txt', 'base\n');
  await execGit(['add', '-A'], repoDir);
  await execGit(['commit', '-m', 'init'], repoDir);

  await execGit(['checkout', '-b', 'feature'], repoDir);
  writeRepoFile(repoDir, 'a.txt', 'feature\n');
  await execGit(['add', '--', 'a.txt'], repoDir);
  await execGit(['commit', '-m', 'feature: edit a'], repoDir);

  await execGit(['checkout', 'main'], repoDir);
  writeRepoFile(repoDir, 'a.txt', 'main\n');
  await execGit(['add', '--', 'a.txt'], repoDir);
  await execGit(['commit', '-m', 'main: edit a'], repoDir);

  const server = await spawnPanelServer({
    workspacePaths: [repoDir],
    preferencesDir: path.join(tempRoot, 'prefs'),
  });

  t.after(async () => {
    await server.close();
    await browser.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const page = await browser.newPage({ width: 460, height: 760 });
  await page.navigate(server.url);
  await page.waitFor(
    `document.querySelector('[data-testid="commit-primary-btn"]')?.dataset.actionState === 'clean-disabled'`,
    { description: 'initial clean repo loaded', timeoutMs: 12_000 },
  );

  const readValidationState = () => page.evaluate(`(() => {
    const input = document.querySelector('[data-testid="commit-message-input"]');
    const msg = document.querySelector('[data-testid="commit-validation-msg"]');
    return {
      hasErrorClass: input.classList.contains('has-error'),
      msgVisible: !msg.classList.contains('hidden'),
      focused: document.activeElement === input,
    };
  })()`);

  // 1) 工作区有更改 -> 空说明点提交触发校验 -> 终端完整提交变干净（clean-disabled）后校验提示清除，再次改动不复活
  writeRepoFile(repoDir, 'a.txt', 'main-dirty\n');
  await page.waitFor(
    `document.querySelector('[data-testid="commit-primary-btn"]')?.dataset.actionState === 'commit'`,
    { description: 'dirty repo shows commit button', timeoutMs: 10_000 },
  );
  await page.clickSelector('[data-testid="commit-primary-btn"]');
  assert.deepEqual(await readValidationState(), { hasErrorClass: true, msgVisible: true, focused: true });

  await execGit(['add', '--', 'a.txt'], repoDir);
  await execGit(['commit', '-m', 'cli: full commit'], repoDir);
  await page.waitFor(
    `document.querySelector('[data-testid="commit-primary-btn"]')?.dataset.actionState === 'clean-disabled'`,
    { description: 'watcher refreshed clean state after CLI commit', timeoutMs: 10_000 },
  );
  assert.deepEqual(
    await readValidationState(),
    { hasErrorClass: false, msgVisible: false, focused: true },
    '终端提交清空变更后不得残留空提交说明校验提示',
  );

  writeRepoFile(repoDir, 'a.txt', 'next-dirty\n');
  await page.waitFor(
    `document.querySelector('[data-testid="commit-primary-btn"]')?.dataset.actionState === 'commit'`,
    { description: 'subsequent edit shows commit button again', timeoutMs: 10_000 },
  );
  assert.deepEqual(
    { ...(await readValidationState()), focused: undefined },
    { hasErrorClass: false, msgVisible: false, focused: undefined },
    '再次产生改动后不得重新弹出旧的校验提示',
  );

  // 2) 部分外部提交（HEAD 变化但仍有未提交文件 a.txt）：校验提示同样应清除
  writeRepoFile(repoDir, 'b.txt', 'b-dirty\n');
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="change-file-unstaged"][data-file-path="b.txt"]'))`,
    { description: 'b.txt appears in unstaged changes', timeoutMs: 10_000 },
  );
  await page.clickSelector('[data-testid="commit-primary-btn"]');
  assert.deepEqual(await readValidationState(), { hasErrorClass: true, msgVisible: true, focused: true });

  await execGit(['add', '--', 'b.txt'], repoDir);
  await execGit(['commit', '-m', 'cli: partial commit'], repoDir);
  await page.waitFor(
    `!document.querySelector('[data-testid="change-file-unstaged"][data-file-path="b.txt"]')
      && !document.querySelector('[data-testid="change-file-staged"][data-file-path="b.txt"]')
      && Boolean(document.querySelector('[data-testid="change-file-unstaged"][data-file-path="a.txt"]'))`,
    { description: 'partial CLI commit refreshed changes with a.txt remaining', timeoutMs: 10_000 },
  );
  assert.deepEqual(
    { ...(await readValidationState()), focused: undefined },
    { hasErrorClass: false, msgVisible: false, focused: undefined },
    'HEAD 推进后即使仍有其他未提交文件，也应清除旧的空提交说明校验提示',
  );

  // 3) HEAD 未变但出现合并冲突（conflict-blocked）：校验提示也应清除
  await execGit(['checkout', '--', 'a.txt'], repoDir);
  writeRepoFile(repoDir, 'scratch.txt', 'untracked\n');
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="change-file-unstaged"][data-file-path="scratch.txt"]'))
      && !document.querySelector('[data-testid="change-file-unstaged"][data-file-path="a.txt"]')`,
    { description: 'scratch.txt ready for conflict test', timeoutMs: 10_000 },
  );
  await page.clickSelector('[data-testid="commit-primary-btn"]');
  assert.deepEqual(await readValidationState(), { hasErrorClass: true, msgVisible: true, focused: true });

  await execGit(['merge', 'feature'], repoDir).catch(() => {
    // 预期产生合并冲突
  });
  await page.waitFor(
    `document.querySelector('[data-testid="commit-primary-btn"]')?.dataset.actionState === 'conflict-blocked'`,
    { description: 'watcher refreshed conflict-blocked state', timeoutMs: 10_000 },
  );
  assert.deepEqual(
    { ...(await readValidationState()), focused: undefined },
    { hasErrorClass: false, msgVisible: false, focused: undefined },
    '进入冲突阻断状态后不得残留空提交说明校验提示',
  );

  const sceneDErrors = page.getErrors();
  assert.deepEqual(sceneDErrors.consoleErrors, [], `Scenario D had console errors: ${sceneDErrors.consoleErrors.join('; ')}`);
  assert.deepEqual(sceneDErrors.pageErrors, [], `Scenario D had page errors: ${sceneDErrors.pageErrors.join('; ')}`);
  await page.close();
});
