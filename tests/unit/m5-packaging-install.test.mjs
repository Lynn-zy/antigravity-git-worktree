import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  collectBackendReloadWatchFiles,
  removeSidecarPidFile,
  startSelfReloadWatcher,
  writeSidecarPidFile,
} from "../../sidecars/panel/main.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");

/**
 * 判断字节缓冲区是否以 UTF-8 BOM 开头。
 * @param {Buffer} buffer - 文件原始字节缓冲区。
 * @returns {boolean} 是否包含 UTF-8 BOM。
 */
const hasUtf8Bom = (buffer) =>
  buffer.length >= 3 &&
  buffer[0] === 0xef &&
  buffer[1] === 0xbb &&
  buffer[2] === 0xbf;

/**
 * 规范化跨平台文件路径以便比较 Junction 目标是否指向预期源目录。
 * @param {string} rawPath - 原始文件系统路径。
 * @returns {string} 去除 \\?\ 前缀与末尾分隔符的规范路径。
 */
const normalizeComparablePath = (rawPath) => {
  const withoutDevicePrefix = rawPath.replace(/^\\\\\?\\/, "");
  const resolved = path.resolve(withoutDevicePrefix).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

/**
 * 在临时目录构造模拟完整源码仓库夹具（含多层运行文件与应跳过产物）。
 * @param {string} fixtureRoot - 临时源码仓库根目录。
 * @returns {void} 无返回值；在磁盘写入测试所需源码树与哨兵文件。
 */
const createFixtureSourceRepo = (fixtureRoot) => {
  const write = (relPath, content) => {
    const fullPath = path.join(fixtureRoot, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, "utf8");
  };

  write(
    "plugin.json",
    fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8"),
  );
  write(
    "assets/logo.svg",
    fs.readFileSync(path.join(REPO_ROOT, "assets", "logo.svg"), "utf8"),
  );
  write(
    "sidecars/panel/sidecar.json",
    fs.readFileSync(
      path.join(REPO_ROOT, "sidecars", "panel", "sidecar.json"),
      "utf8",
    ),
  );
  write("sidecars/panel/package.json", '{"type":"module","private":true}\n');
  write("sidecars/panel/main.mjs", 'export const boot = () => "ok";\n');
  write(
    "sidecars/panel/backend/discovery.mjs",
    "export const discover = () => [];\n",
  );
  write(
    "sidecars/panel/public/index.html",
    "<!doctype html><title>Git Graph</title>\n",
  );
  write(
    "sidecars/panel/public/modules/graph-layout.js",
    "export const computeGraphTopology = () => [];\n",
  );

  // 应被白名单拷贝显式跳过的非运行及临时产物
  write(".git/HEAD", "ref: refs/heads/main\n");
  write("docs/spec.md", "# Spec\n");
  write("tests/unit/dummy.test.mjs", "// dummy test\n");
  write("README.md", "# Fixture README\n");
  write("README.en.md", "# Fixture English README\n");
  write("src-sentinel.txt", "KEEP_SOURCE_INTACT\n");
  write("sidecars/panel/debug.log", "runtime noise\n");
  write("sidecars/panel/README.md", "internal readme\n");
  write("sidecars/panel/tmp/cache.json", "{}");
  write("sidecars/panel/.scratch/notes.txt", "scratch");
  write(
    "sidecars/panel/node_modules/fake-pkg/index.js",
    "module.exports = {};\n",
  );

  fs.mkdirSync(path.join(fixtureRoot, "scripts"), { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, "scripts", "install.ps1"),
    path.join(fixtureRoot, "scripts", "install.ps1"),
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "scripts", "install.sh"),
    path.join(fixtureRoot, "scripts", "install.sh"),
  );
};

/**
 * 断言测试夹具源码仓库中的关键文件与哨兵完好无损。
 * @param {string} fixtureRoot - 临时源码仓库根目录。
 * @returns {void} 无返回值；若任意源码文件丢失则抛出断言失败。
 */
const assertFixtureSourceIntact = (fixtureRoot) => {
  assert.equal(
    fs.readFileSync(path.join(fixtureRoot, "src-sentinel.txt"), "utf8"),
    "KEEP_SOURCE_INTACT\n",
  );
  assert.ok(fs.existsSync(path.join(fixtureRoot, ".git", "HEAD")));
  assert.ok(fs.existsSync(path.join(fixtureRoot, "docs", "spec.md")));
  assert.ok(
    fs.existsSync(path.join(fixtureRoot, "sidecars", "panel", "main.mjs")),
  );
  assert.ok(
    fs.existsSync(
      path.join(fixtureRoot, "sidecars", "panel", "backend", "discovery.mjs"),
    ),
  );
};

/**
 * 安全清理临时目录，优先拆除可能残留的符号链接或 Junction。
 * @param {string} dirPath - 待删除的临时根目录。
 * @param {string | null} [maybeLinkPath] - 可选的链接目标路径。
 * @returns {void} 无返回值；释放临时磁盘资源。
 */
const cleanupTempDir = (dirPath, maybeLinkPath = null) => {
  if (maybeLinkPath) {
    try {
      const stat = fs.lstatSync(maybeLinkPath);
      if (stat.isSymbolicLink()) {
        if (process.platform === "win32") {
          fs.rmdirSync(maybeLinkPath);
        } else {
          fs.unlinkSync(maybeLinkPath);
        }
      }
    } catch {
      // 链接已被测试卸载时忽略
    }
  }
  fs.rmSync(dirPath, { recursive: true, force: true });
};

/**
 * 调用指定 PowerShell 可执行文件运行 install.ps1 并返回捕获结果。
 * @param {string} shellExe - PowerShell 可执行文件名（如 powershell.exe 或 pwsh）。
 * @param {string} scriptPath - install.ps1 文件路径。
 * @param {string[]} scriptArgs - 传递给 install.ps1 的参数列表。
 * @returns {{ status: number, stdout: string, stderr: string }} 退出码与标准流输出。
 */
const runPowershellInstaller = (shellExe, scriptPath, scriptArgs) => {
  try {
    const stdout = execFileSync(
      shellExe,
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptPath,
        ...scriptArgs,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    return {
      status: typeof error.status === "number" ? error.status : 1,
      stdout: error.stdout ? String(error.stdout) : "",
      stderr: error.stderr ? String(error.stderr) : error.message,
    };
  }
};

/**
 * 检测当前系统上可用的非 WSL 存根 bash 可执行文件。
 * @returns {string | null} 可用 bash 命令路径，不存在时返回 null。
 */
const findWorkingBash = () => {
  const candidates =
    process.platform === "win32"
      ? ["bash", "C:\\Program Files\\Git\\bin\\bash.exe"]
      : ["bash"];

  for (const candidate of candidates) {
    try {
      const probe = execFileSync(candidate, ["--version"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (probe.toLowerCase().includes("bash")) {
        return candidate;
      }
    } catch {
      // 忽略不存在或不可运行的候选路径
    }
  }
  return null;
};

/**
 * 检测系统中是否存在 PowerShell 7+（pwsh）。
 * @returns {boolean} 是否可运行 pwsh。
 */
const hasPwsh = () => {
  try {
    execFileSync(
      "pwsh",
      ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return true;
  } catch {
    return false;
  }
};

/**
 * 断言安装/卸载脚本的标准输出符合「先中文段、空行分隔、后英文段」的双语格式且无乱码。
 * @param {string} output - 脚本标准输出文本。
 * @param {RegExp[]} zhPatterns - 中文段须全部匹配的模式列表。
 * @param {RegExp[]} enPatterns - 英文段须全部匹配的模式列表。
 * @returns {void} 无返回值；不满足时抛出断言失败。
 */
const assertBilingualBlocks = (output, zhPatterns, enPatterns) => {
  assert.equal(
    output.includes("\uFFFD"),
    false,
    "output must not contain replacement char",
  );
  const blocks = output.replace(/\r\n/g, "\n").trim().split(/\n\n+/);
  assert.equal(
    blocks.length,
    2,
    `expected 2 bilingual blocks (zh then en), got: ${JSON.stringify(output)}`,
  );
  const [zhBlock, enBlock] = blocks;
  for (const pattern of zhPatterns) {
    assert.match(zhBlock, pattern);
  }
  for (const pattern of enPatterns) {
    assert.match(enBlock, pattern);
  }
};

test("plugin.json matches spec 8.1 and has no UTF-8 BOM", () => {
  const manifestPath = path.join(REPO_ROOT, "plugin.json");
  const rawBytes = fs.readFileSync(manifestPath);
  assert.equal(
    hasUtf8Bom(rawBytes),
    false,
    "plugin.json must not contain UTF-8 BOM",
  );

  const manifest = JSON.parse(rawBytes.toString("utf8"));
  assert.equal(manifest.name, "antigravity-git-worktree");
  assert.equal(manifest.displayName, "Git Graph");
  assert.match(manifest.version, /^\d+\.\d+\.\d+/);
  assert.equal(manifest.version, "0.1.0");
  assert.equal(
    manifest.description,
    "VS Code-style Source Control and inline SVG Commit Graph in the Antigravity Auxiliary Pane.",
  );
  assert.equal(manifest.logo, "assets/logo.svg");
  assert.equal(
    manifest.repository,
    "https://github.com/Lynn-zy/antigravity-git-worktree",
  );
  assert.ok(
    fs.existsSync(path.join(REPO_ROOT, manifest.logo)),
    "logo file must exist",
  );
});

test("sidecars/panel/sidecar.json matches spec 8.1 and forbids unsafe keys/templates", () => {
  const sidecarPath = path.join(REPO_ROOT, "sidecars", "panel", "sidecar.json");
  const rawBytes = fs.readFileSync(sidecarPath);
  assert.equal(
    hasUtf8Bom(rawBytes),
    false,
    "sidecar.json must not contain UTF-8 BOM",
  );

  const rawText = rawBytes.toString("utf8");
  assert.equal(
    rawText.includes("${HOME}"),
    false,
    "sidecar.json must not use ${HOME}",
  );
  assert.equal(
    rawText.includes("disable_sandbox"),
    false,
    "sidecar.json must not disable sandbox",
  );
  assert.equal(
    rawText.includes("agent_permissions"),
    false,
    "sidecar.json must not include agent_permissions",
  );

  const sidecar = JSON.parse(rawText);
  assert.equal(sidecar.command, "node");
  assert.deepEqual(sidecar.args, ["--max-old-space-size=192", "main.mjs"]);
  assert.equal(sidecar.restart_policy, "always");
  assert.equal(sidecar.display_name, "Git Graph");
  assert.equal(
    sidecar.description,
    "Source Control and Commit Graph following the active conversation workspace.",
  );
  assert.equal(sidecar.has_web_ui, true);
  assert.deepEqual(sidecar.ui_config, {
    display_name: "Git Graph",
    views: [
      {
        path: "/",
        entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
        title: "Git Graph",
      },
    ],
  });
  assert.equal("sandbox" in sidecar, false);
});

test("assets/logo.svg is valid standalone vector SVG with zero external references", () => {
  const logoPath = path.join(REPO_ROOT, "assets", "logo.svg");
  const rawBytes = fs.readFileSync(logoPath);
  assert.equal(
    hasUtf8Bom(rawBytes),
    false,
    "logo.svg should not contain UTF-8 BOM",
  );

  const svgText = rawBytes.toString("utf8");
  assert.match(
    svgText,
    /^<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]*>/,
  );
  assert.match(svgText, /\bviewBox="[^"]+"/);
  assert.match(svgText, /<\/svg>\s*$/);
  assert.match(svgText, /<path\b/);

  // 禁止任何外网或外部资源引用
  assert.doesNotMatch(svgText, /https?:\/\/(?!www\.w3\.org\/2000\/svg)/i);
  assert.doesNotMatch(svgText, /<image\b/i);
  assert.doesNotMatch(svgText, /xlink:href/i);
  assert.doesNotMatch(svgText, /@import/i);
  assert.doesNotMatch(svgText, /url\(/i);
});

test(
  "scripts/install.ps1 works end-to-end on Windows (copy, overwrite, Junction -Link, safe overwrite, -Uninstall)",
  { skip: process.platform !== "win32" },
  () => {
    const ps1Path = path.join(REPO_ROOT, "scripts", "install.ps1");
    const ps1Bytes = fs.readFileSync(ps1Path);
    assert.equal(
      hasUtf8Bom(ps1Bytes),
      true,
      "install.ps1 must have a single UTF-8 BOM for PS 5.1 safety",
    );
    assert.equal(
      ps1Bytes.subarray(3, 6).equals(Buffer.from([0xef, 0xbb, 0xbf])),
      false,
      "install.ps1 must not have duplicate BOM",
    );

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ag_gw_ps1_"));
    const realTargetDir = path.join(tempRoot, "real install target");
    const fixtureSrcDir = path.join(tempRoot, "fixture-src");
    const fixtureTargetDir = path.join(
      tempRoot,
      "plugins with space",
      "antigravity-git-worktree",
    );

    try {
      // 0. 静态 AST 验证默认 TargetDir 与参数定义（不触碰真实 ~/.gemini/config/）
      const astCheck = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `$ast = [System.Management.Automation.Language.Parser]::ParseFile('${ps1Path.replace(/'/g, "''")}', [ref]$null, [ref]$null); $ast.ParamBlock.Parameters | ForEach-Object { $_.Name.VariablePath.UserPath + '=' + $_.DefaultValue.Extent.Text }`,
        ],
        { encoding: "utf8" },
      );
      assert.match(
        astCheck,
        /TargetDir=\(Join-Path \$home '\.gemini\\config\\plugins\\antigravity-git-worktree'\)/,
      );
      assert.match(astCheck, /Link=/);
      assert.match(astCheck, /Uninstall=/);

      const helpOut = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `if ([Console]::IsOutputRedirected) { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) }; Get-Help '${ps1Path.replace(/'/g, "''")}' -Detailed | Out-String`,
        ],
        { encoding: "utf8" },
      );
      assert.equal(
        helpOut.includes("\uFFFD"),
        false,
        "help output must not contain replacement char",
      );
      assert.match(
        helpOut,
        /安装、更新或卸载 Antigravity 2\.0 "Git Graph" 插件/,
      );
      assert.match(
        helpOut,
        /Install, update, or uninstall the Antigravity 2\.0 "Git Graph" plugin/,
      );

      // 1. 直接针对真实仓库执行默认拷贝安装
      const realInstall = runPowershellInstaller("powershell.exe", ps1Path, [
        "-TargetDir",
        realTargetDir,
      ]);
      assert.equal(realInstall.status, 0, realInstall.stderr);
      assertBilingualBlocks(
        realInstall.stdout,
        [
          /已将 "Git Graph" \(antigravity-git-worktree\) 安装至/,
          /下一步：打开 Antigravity Customizations 并启用 "Git Graph"/,
        ],
        [
          /Installed 'Git Graph' \(antigravity-git-worktree\) to:/,
          /Next step: Open Antigravity Customizations and enable "Git Graph"/,
        ],
      );

      assert.ok(fs.existsSync(path.join(realTargetDir, "plugin.json")));
      assert.ok(fs.existsSync(path.join(realTargetDir, "assets", "logo.svg")));
      assert.ok(
        fs.existsSync(
          path.join(realTargetDir, "sidecars", "panel", "sidecar.json"),
        ),
      );
      for (const excluded of [
        ".git",
        "docs",
        "tests",
        "scripts",
        "README.md",
        "README.en.md",
        "AGENTS.md",
        "GLOSSARY.md",
      ]) {
        assert.equal(
          fs.existsSync(path.join(realTargetDir, excluded)),
          false,
          `${excluded} must not be copied`,
        );
      }

      // 2. 在完整夹具仓库验证嵌套目录拷贝、过滤、二次覆盖、Junction -Link、安全覆盖与 -Uninstall
      createFixtureSourceRepo(fixtureSrcDir);
      const fixturePs1 = path.join(fixtureSrcDir, "scripts", "install.ps1");

      const copyInstall = runPowershellInstaller("powershell.exe", fixturePs1, [
        "-TargetDir",
        fixtureTargetDir,
      ]);
      assert.equal(copyInstall.status, 0, copyInstall.stderr);
      assert.ok(fs.existsSync(path.join(fixtureTargetDir, "plugin.json")));
      assert.ok(
        fs.existsSync(path.join(fixtureTargetDir, "assets", "logo.svg")),
      );
      assert.ok(
        fs.existsSync(
          path.join(fixtureTargetDir, "sidecars", "panel", "sidecar.json"),
        ),
      );
      assert.ok(
        fs.existsSync(
          path.join(fixtureTargetDir, "sidecars", "panel", "main.mjs"),
        ),
      );
      assert.ok(
        fs.existsSync(
          path.join(
            fixtureTargetDir,
            "sidecars",
            "panel",
            "backend",
            "discovery.mjs",
          ),
        ),
      );
      assert.ok(
        fs.existsSync(
          path.join(
            fixtureTargetDir,
            "sidecars",
            "panel",
            "public",
            "modules",
            "graph-layout.js",
          ),
        ),
      );

      for (const skippedPath of [
        ".git",
        "docs",
        "tests",
        "scripts",
        "README.md",
        "README.en.md",
        "src-sentinel.txt",
        "sidecars/panel/debug.log",
        "sidecars/panel/README.md",
        "sidecars/panel/tmp",
        "sidecars/panel/.scratch",
        "sidecars/panel/node_modules",
      ]) {
        assert.equal(
          fs.existsSync(path.join(fixtureTargetDir, skippedPath)),
          false,
          `excluded path ${skippedPath} must be skipped`,
        );
      }

      // 3. 二次覆盖拷贝应清理旧残留文件并保留完整运行文件
      fs.writeFileSync(path.join(fixtureTargetDir, "stale.txt"), "old", "utf8");
      const overwriteInstall = runPowershellInstaller(
        "powershell.exe",
        fixturePs1,
        ["-TargetDir", fixtureTargetDir],
      );
      assert.equal(overwriteInstall.status, 0, overwriteInstall.stderr);
      assertBilingualBlocks(
        overwriteInstall.stdout,
        [
          /已更新 "Git Graph" \(antigravity-git-worktree\)/,
          /先关闭再重新开启 "Git Graph"/,
        ],
        [
          /Updated 'Git Graph' \(antigravity-git-worktree\) at:/,
          /toggle "Git Graph" off and back on/,
        ],
      );
      assert.equal(
        fs.existsSync(path.join(fixtureTargetDir, "stale.txt")),
        false,
      );
      assert.ok(
        fs.existsSync(
          path.join(fixtureTargetDir, "sidecars", "panel", "main.mjs"),
        ),
      );

      // 4. -Link 建立 Junction 指向夹具源码仓库
      const linkInstall = runPowershellInstaller("powershell.exe", fixturePs1, [
        "-TargetDir",
        fixtureTargetDir,
        "-Link",
      ]);
      assert.equal(linkInstall.status, 0, linkInstall.stderr);
      assertBilingualBlocks(
        linkInstall.stdout,
        [
          /已创建 "Git Graph" \(antigravity-git-worktree\) 目录联接（Junction）/,
          /先关闭再重新开启 "Git Graph"/,
        ],
        [
          /Linked 'Git Graph' \(antigravity-git-worktree\) junction:/,
          /toggle "Git Graph" off and back on/,
        ],
      );
      const linkStat = fs.lstatSync(fixtureTargetDir);
      assert.equal(
        linkStat.isSymbolicLink(),
        true,
        "-Link target must be a Junction/ReparsePoint",
      );
      assert.equal(
        normalizeComparablePath(fs.readlinkSync(fixtureTargetDir)),
        normalizeComparablePath(fixtureSrcDir),
      );
      assertFixtureSourceIntact(fixtureSrcDir);

      // 5. 在目标为 Junction 时执行默认拷贝覆盖：必须只删 Junction 本身而保留源仓库完好
      const copyOverLink = runPowershellInstaller(
        "powershell.exe",
        fixturePs1,
        ["-TargetDir", fixtureTargetDir],
      );
      assert.equal(copyOverLink.status, 0, copyOverLink.stderr);
      assert.equal(fs.lstatSync(fixtureTargetDir).isSymbolicLink(), false);
      assert.ok(
        fs.existsSync(
          path.join(fixtureTargetDir, "sidecars", "panel", "main.mjs"),
        ),
      );
      assertFixtureSourceIntact(fixtureSrcDir);

      // 6. 再次 -Link 后执行 -Uninstall：仅移除 Junction，源码树保持完好
      const relink = runPowershellInstaller("powershell.exe", fixturePs1, [
        "-TargetDir",
        fixtureTargetDir,
        "-Link",
      ]);
      assert.equal(relink.status, 0, relink.stderr);
      assert.equal(fs.lstatSync(fixtureTargetDir).isSymbolicLink(), true);

      const uninstallLink = runPowershellInstaller(
        "powershell.exe",
        fixturePs1,
        ["-TargetDir", fixtureTargetDir, "-Uninstall"],
      );
      assert.equal(uninstallLink.status, 0, uninstallLink.stderr);
      assertBilingualBlocks(
        uninstallLink.stdout,
        [/已卸载 "Git Graph" \(antigravity-git-worktree\)/],
        [/Uninstalled 'Git Graph' \(antigravity-git-worktree\) from:/],
      );
      assert.equal(
        fs.existsSync(fixtureTargetDir),
        false,
        "Junction target must be removed",
      );
      assertFixtureSourceIntact(fixtureSrcDir);

      // 7. 幂等卸载不存在目录应成功退出
      const uninstallMissing = runPowershellInstaller(
        "powershell.exe",
        fixturePs1,
        ["-TargetDir", fixtureTargetDir, "-Uninstall"],
      );
      assert.equal(uninstallMissing.status, 0, uninstallMissing.stderr);
      assertBilingualBlocks(
        uninstallMissing.stdout,
        [/未在以下路径检测到已安装的 "Git Graph"/],
        [/Plugin 'Git Graph' is not installed at:/],
      );

      // 8. 参数互斥与源码防误删守卫
      const conflictFlags = runPowershellInstaller(
        "powershell.exe",
        fixturePs1,
        ["-TargetDir", fixtureTargetDir, "-Link", "-Uninstall"],
      );
      assert.notEqual(conflictFlags.status, 0);

      const selfTargetGuard = runPowershellInstaller(
        "powershell.exe",
        fixturePs1,
        ["-TargetDir", fixtureSrcDir, "-Uninstall"],
      );
      assert.notEqual(selfTargetGuard.status, 0);
      assertFixtureSourceIntact(fixtureSrcDir);

      // 9. 若安装有 pwsh（PowerShell 7+），顺带验证兼容执行
      if (hasPwsh()) {
        const pwshTarget = path.join(tempRoot, "pwsh-target");
        const pwshInstall = runPowershellInstaller("pwsh", fixturePs1, [
          "-TargetDir",
          pwshTarget,
          "-Link",
        ]);
        assert.equal(pwshInstall.status, 0, pwshInstall.stderr);
        assert.equal(fs.lstatSync(pwshTarget).isSymbolicLink(), true);

        const pwshUninstall = runPowershellInstaller("pwsh", fixturePs1, [
          "-TargetDir",
          pwshTarget,
          "-Uninstall",
        ]);
        assert.equal(pwshUninstall.status, 0, pwshUninstall.stderr);
        assert.equal(fs.existsSync(pwshTarget), false);
        assertFixtureSourceIntact(fixtureSrcDir);
      }
    } finally {
      cleanupTempDir(tempRoot, fixtureTargetDir);
    }
  },
);

test(
  "scripts/install.ps1 handles locked sidecars/panel CWD on Windows (in-place overwrite + transient lock retry on -Uninstall)",
  { skip: process.platform !== "win32" },
  async () => {
    const spawnCwdHolder = (cwd, scriptBody) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["-e", scriptBody], {
          cwd,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let ready = false;
        let stderrText = "";

        const stop = () =>
          new Promise((done) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              done();
              return;
            }
            child.once("exit", () => done());
            child.kill();
          });

        child.stderr.on("data", (chunk) => {
          stderrText += String(chunk);
        });
        child.stdout.on("data", (chunk) => {
          if (!ready && String(chunk).includes("READY")) {
            ready = true;
            resolve({ child, stop });
          }
        });
        child.once("error", (err) => {
          if (!ready) reject(err);
        });
        child.once("exit", (code) => {
          if (!ready) {
            reject(
              new Error(
                `CWD holder exited before READY (code=${code}): ${stderrText}`,
              ),
            );
          }
        });
      });

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ag_gw_ps1_lock_"));
    const fixtureSrcDir = path.join(tempRoot, "fixture-src");
    const targetDir = path.join(tempRoot, "antigravity-git-worktree");
    const activeHolders = [];

    try {
      createFixtureSourceRepo(fixtureSrcDir);
      const fixturePs1 = path.join(fixtureSrcDir, "scripts", "install.ps1");

      // 首次拷贝安装
      const initialInstall = runPowershellInstaller(
        "powershell.exe",
        fixturePs1,
        ["-TargetDir", targetDir],
      );
      assert.equal(initialInstall.status, 0, initialInstall.stderr);

      // 在已安装目录植入多种旧残留文件与目录，并更新源码树
      const panelDir = path.join(targetDir, "sidecars", "panel");
      fs.writeFileSync(
        path.join(targetDir, "stale-root.txt"),
        "obsolete",
        "utf8",
      );
      fs.writeFileSync(
        path.join(panelDir, "stale-panel.mjs"),
        "export {};\n",
        "utf8",
      );
      fs.mkdirSync(path.join(panelDir, "old-dir"), { recursive: true });
      fs.writeFileSync(
        path.join(panelDir, "old-dir", "legacy.txt"),
        "old",
        "utf8",
      );
      fs.mkdirSync(path.join(targetDir, "sidecars", "legacy-sidecar"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(targetDir, "sidecars", "legacy-sidecar", "x.txt"),
        "old",
        "utf8",
      );

      fs.writeFileSync(
        path.join(fixtureSrcDir, "sidecars", "panel", "main.mjs"),
        'export const boot = () => "v2";\n',
        "utf8",
      );
      fs.writeFileSync(
        path.join(fixtureSrcDir, "sidecars", "panel", "backend", "new-mod.mjs"),
        "export const added = true;\n",
        "utf8",
      );

      // 1. 模拟 Antigravity 正在运行 sidecar（子进程持续占用 sidecars/panel 为 CWD）
      const persistentHolder = await spawnCwdHolder(
        panelDir,
        'process.stdout.write("READY\\n"); setInterval(() => {}, 10000);',
      );
      activeHolders.push(persistentHolder);

      // 首次重装必须一次成功，不得抛出目录被占用 IOException
      const overwriteWhileRunning = runPowershellInstaller(
        "powershell.exe",
        fixturePs1,
        ["-TargetDir", targetDir],
      );
      assert.equal(
        overwriteWhileRunning.status,
        0,
        overwriteWhileRunning.stderr,
      );
      assert.equal(
        fs.readFileSync(path.join(panelDir, "main.mjs"), "utf8"),
        'export const boot = () => "v2";\n',
      );
      assert.ok(fs.existsSync(path.join(panelDir, "backend", "new-mod.mjs")));
      assert.equal(
        fs.existsSync(path.join(targetDir, "stale-root.txt")),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(panelDir, "stale-panel.mjs")),
        false,
      );
      assert.equal(fs.existsSync(path.join(panelDir, "old-dir")), false);
      assert.equal(
        fs.existsSync(path.join(targetDir, "sidecars", "legacy-sidecar")),
        false,
      );
      assert.equal(
        persistentHolder.child.exitCode,
        null,
        "sidecar CWD holder should still be alive",
      );
      assertFixtureSourceIntact(fixtureSrcDir);

      if (hasPwsh()) {
        fs.writeFileSync(
          path.join(fixtureSrcDir, "sidecars", "panel", "main.mjs"),
          'export const boot = () => "v3";\n',
          "utf8",
        );
        const pwshOverwrite = runPowershellInstaller("pwsh", fixturePs1, [
          "-TargetDir",
          targetDir,
        ]);
        assert.equal(pwshOverwrite.status, 0, pwshOverwrite.stderr);
        assert.equal(
          fs.readFileSync(path.join(panelDir, "main.mjs"), "utf8"),
          'export const boot = () => "v3";\n',
        );
      }

      // 3. 持续占用 CWD 时执行 -Uninstall 应给出明确可操作错误，而非裸 Delete 堆栈
      const blockedUninstall = runPowershellInstaller(
        "powershell.exe",
        fixturePs1,
        ["-TargetDir", targetDir, "-Uninstall"],
      );
      assert.notEqual(blockedUninstall.status, 0);
      assert.match(blockedUninstall.stderr, /Antigravity Customizations/i);
      assert.match(blockedUninstall.stderr, /locked by another process/i);

      await persistentHolder.stop();

      // 2. 模拟卸载时宿主监听到 plugin.json 消失后约 250ms 退出 sidecar：-Uninstall 应自动重试并一次成功
      const reinstallBeforeTransient = runPowershellInstaller(
        "powershell.exe",
        fixturePs1,
        ["-TargetDir", targetDir],
      );
      assert.equal(
        reinstallBeforeTransient.status,
        0,
        reinstallBeforeTransient.stderr,
      );

      const pluginJsonPath = path.join(targetDir, "plugin.json");
      const transientHolder = await spawnCwdHolder(
        panelDir,
        `const fs = require('node:fs');
         process.stdout.write("READY\\n");
         const timer = setInterval(() => {
           if (!fs.existsSync(${JSON.stringify(pluginJsonPath)})) {
             clearInterval(timer);
             setTimeout(() => process.exit(0), 250);
           }
         }, 40);`,
      );
      activeHolders.push(transientHolder);

      const transientUninstall = runPowershellInstaller(
        "powershell.exe",
        fixturePs1,
        ["-TargetDir", targetDir, "-Uninstall"],
      );
      assert.equal(transientUninstall.status, 0, transientUninstall.stderr);
      assert.equal(
        fs.existsSync(targetDir),
        false,
        "targetDir must be fully removed after lock release",
      );
      assertFixtureSourceIntact(fixtureSrcDir);
    } finally {
      for (const holder of activeHolders) {
        await holder.stop();
      }
      cleanupTempDir(tempRoot);
    }
  },
);

test("scripts/install.sh adheres to bash/LF/shebang/whitelist/symlink-safety rules and passes bash -n", () => {
  const shPath = path.join(REPO_ROOT, "scripts", "install.sh");
  const rawBytes = fs.readFileSync(shPath);
  assert.equal(
    hasUtf8Bom(rawBytes),
    false,
    "install.sh must not contain UTF-8 BOM",
  );
  assert.equal(
    rawBytes.includes(0x0d),
    false,
    "install.sh must use LF line endings without CR",
  );

  const shText = rawBytes.toString("utf8");
  assert.match(shText, /^#!\/usr\/bin\/env bash\n/);
  assert.match(shText, /^set -euo pipefail$/m);
  assert.match(shText, /--target-dir/);
  assert.match(shText, /--link/);
  assert.match(shText, /--uninstall/);
  assert.match(shText, /if \[ -L "\$target" \]; then\s+rm -f "\$target"/);
  assert.match(shText, /ln -s "\$REPO_ROOT" "\$NORMALIZED_TARGET"/);
  assert.match(shText, /plugin\.json/);
  assert.match(shText, /sidecars\/panel/);
  assert.match(shText, /node_modules/);
  assert.match(shText, /\.scratch/);
  assert.match(shText, /\*\.log/);
  assert.match(shText, /Antigravity Customizations/);
  assert.match(shText, /Git Graph/);
  assert.doesNotMatch(shText, /\.gemini\/config\/config\.json/);

  const bashExe = findWorkingBash();
  if (!bashExe) {
    return;
  }

  execFileSync(bashExe, ["-n", shPath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  const shHelpOut = execFileSync(
    bashExe,
    [shPath.replace(/\\/g, "/"), "--help"],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  assert.equal(
    shHelpOut.includes("\uFFFD"),
    false,
    "--help output must not contain replacement char",
  );
  assert.match(shHelpOut, /用法: install\.sh/);
  assert.match(shHelpOut, /显示此帮助信息/);
  assert.match(shHelpOut, /Usage: install\.sh/);
  assert.match(shHelpOut, /Show this help message/);
  assert.ok(
    shHelpOut.indexOf("用法: install.sh") <
      shHelpOut.indexOf("Usage: install.sh"),
  );

  // 使用可用 bash 实测含空格路径下的默认白名单拷贝与安全卸载
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ag_gw_sh_"));
  const fixtureSrcDir = path.join(tempRoot, "fixture src");
  const targetDir = path.join(tempRoot, "sh target dir");

  try {
    createFixtureSourceRepo(fixtureSrcDir);
    const fixtureSh = path
      .join(fixtureSrcDir, "scripts", "install.sh")
      .replace(/\\/g, "/");
    const targetArg = targetDir.replace(/\\/g, "/");

    const copyOut = execFileSync(
      bashExe,
      [fixtureSh, "--target-dir", targetArg],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    assertBilingualBlocks(
      copyOut,
      [
        /已将 "Git Graph" \(antigravity-git-worktree\) 安装至/,
        /下一步：打开 Antigravity Customizations 并启用 "Git Graph"/,
      ],
      [
        /Installed 'Git Graph' \(antigravity-git-worktree\) to:/,
        /Next step: Open Antigravity Customizations and enable "Git Graph"/,
      ],
    );
    assert.ok(fs.existsSync(path.join(targetDir, "plugin.json")));
    assert.ok(fs.existsSync(path.join(targetDir, "assets", "logo.svg")));
    assert.ok(
      fs.existsSync(path.join(targetDir, "sidecars", "panel", "main.mjs")),
    );
    assert.equal(fs.existsSync(path.join(targetDir, "docs")), false);
    assert.equal(fs.existsSync(path.join(targetDir, "README.md")), false);
    assert.equal(fs.existsSync(path.join(targetDir, "README.en.md")), false);
    assert.equal(
      fs.existsSync(path.join(targetDir, "sidecars", "panel", "node_modules")),
      false,
    );
    assert.equal(
      fs.existsSync(path.join(targetDir, "sidecars", "panel", "debug.log")),
      false,
    );

    const updateOut = execFileSync(
      bashExe,
      [fixtureSh, "--target-dir", targetArg],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    assertBilingualBlocks(
      updateOut,
      [
        /已更新 "Git Graph" \(antigravity-git-worktree\)/,
        /先关闭再重新开启 "Git Graph"/,
      ],
      [
        /Updated 'Git Graph' \(antigravity-git-worktree\) at:/,
        /toggle "Git Graph" off and back on/,
      ],
    );

    const uninstallOut = execFileSync(
      bashExe,
      [fixtureSh, "--target-dir", targetArg, "--uninstall"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    assertBilingualBlocks(
      uninstallOut,
      [/已卸载 "Git Graph" \(antigravity-git-worktree\)/],
      [/Uninstalled 'Git Graph' \(antigravity-git-worktree\) from:/],
    );
    assert.equal(fs.existsSync(targetDir), false);

    const uninstallMissingOut = execFileSync(
      bashExe,
      [fixtureSh, "--target-dir", targetArg, "--uninstall"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    assertBilingualBlocks(
      uninstallMissingOut,
      [/未在以下路径检测到已安装的 "Git Graph"/],
      [/Plugin 'Git Graph' is not installed at:/],
    );
    assertFixtureSourceIntact(fixtureSrcDir);
  } finally {
    cleanupTempDir(tempRoot);
  }
});

test("writeSidecarPidFile and removeSidecarPidFile write JSON and guard against deleting a newer process PID", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ag_gw_pid_"));
  const pidPath = path.join(tempRoot, ".sidecar.pid");
  try {
    assert.equal(writeSidecarPidFile({ pidPath, pid: 0 }), false);
    assert.equal(
      writeSidecarPidFile({ pidPath, pid: 24680, startedAt: 1700000000000 }),
      true,
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(pidPath, "utf8")), {
      pid: 24680,
      startedAt: 1700000000000,
      execPath: process.execPath,
    });

    assert.equal(
      writeSidecarPidFile({
        pidPath,
        pid: 24680,
        startedAt: 1700000000000,
        execPath: "C:\\Program Files\\Antigravity\\Antigravity.exe",
      }),
      true,
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(pidPath, "utf8")), {
      pid: 24680,
      startedAt: 1700000000000,
      execPath: "C:\\Program Files\\Antigravity\\Antigravity.exe",
    });

    assert.equal(removeSidecarPidFile({ pidPath, pid: 11111 }), false);
    assert.equal(fs.existsSync(pidPath), true);

    assert.equal(removeSidecarPidFile({ pidPath, pid: 24680 }), true);
    assert.equal(fs.existsSync(pidPath), false);
    assert.equal(removeSidecarPidFile({ pidPath, pid: 24680 }), false);
  } finally {
    cleanupTempDir(tempRoot);
  }
});

test(
  "scripts/install.ps1 automatically restarts running sidecar via .sidecar.pid, guards reused PIDs, and stops sidecar on -Uninstall",
  { skip: process.platform !== "win32" },
  async () => {
    const waitExit = (child, timeoutMs = 2000) =>
      new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve(true);
          return;
        }
        const timer = setTimeout(() => resolve(false), timeoutMs);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve(true);
        });
      });

    const spawnDummyNode = () =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 10000);"], {
        stdio: "ignore",
      });

    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "ag_gw_ps1_restart_"),
    );
    const fixtureSrcDir = path.join(tempRoot, "fixture-src");
    const targetDir = path.join(tempRoot, "antigravity-git-worktree");
    const children = [];

    try {
      createFixtureSourceRepo(fixtureSrcDir);
      const fixturePs1 = path.join(fixtureSrcDir, "scripts", "install.ps1");

      // 首次安装
      const first = runPowershellInstaller("powershell.exe", fixturePs1, [
        "-TargetDir",
        targetDir,
      ]);
      assert.equal(first.status, 0, first.stderr);

      // 1. 模拟运行中的 Sidecar 写下 .sidecar.pid -> 覆盖更新后应自动终止该进程并输出双语自动重启提示
      const proc1 = spawnDummyNode();
      children.push(proc1);
      writeSidecarPidFile({
        pidPath: path.join(targetDir, ".sidecar.pid"),
        pid: proc1.pid,
        startedAt: Date.now(),
      });

      const updateRes = runPowershellInstaller("powershell.exe", fixturePs1, [
        "-TargetDir",
        targetDir,
      ]);
      assert.equal(updateRes.status, 0, updateRes.stderr);
      assert.equal(
        await waitExit(proc1),
        true,
        "running sidecar process must be stopped for host auto-restart",
      );
      assert.equal(fs.existsSync(path.join(targetDir, ".sidecar.pid")), false);
      assertBilingualBlocks(
        updateRes.stdout,
        [
          /已更新 "Git Graph"/,
          new RegExp(
            `已自动重启运行中的 "Git Graph" Sidecar（PID ${proc1.pid}）`,
          ),
        ],
        [
          /Updated 'Git Graph'/,
          new RegExp(
            `Automatically restarted the running "Git Graph" sidecar \\(PID ${proc1.pid}\\)`,
          ),
        ],
      );

      // 2. 模拟 PID 复用（记录的 startedAt 远早于进程启动时间）-> 必须跳过，不能误杀
      const proc2 = spawnDummyNode();
      children.push(proc2);
      writeSidecarPidFile({
        pidPath: path.join(targetDir, ".sidecar.pid"),
        pid: proc2.pid,
        startedAt: 1000,
      });

      const reusedRes = runPowershellInstaller("powershell.exe", fixturePs1, [
        "-TargetDir",
        targetDir,
      ]);
      assert.equal(reusedRes.status, 0, reusedRes.stderr);
      assert.equal(
        proc2.exitCode,
        null,
        "reused PID with mismatched start time must not be killed",
      );
      assertBilingualBlocks(
        reusedRes.stdout,
        [/已更新 "Git Graph"/, /先关闭再重新开启 "Git Graph"/],
        [/Updated 'Git Graph'/, /toggle "Git Graph" off and back on/],
      );
      proc2.kill();

      // 2.5 模拟 Antigravity Electron 宿主（非 node 可执行文件）运行 Sidecar：
      //     命令行含 main.mjs 时应精准重启；不含 main.mjs/sidecar_sdk 的普通宿主进程绝不可误杀
      const pwshExe = path.join(
        process.env.SystemRoot || "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      );
      const hostSidecarProc = spawn(
        pwshExe,
        ["-NoProfile", "-Command", "Start-Sleep -Seconds 30; # main.mjs"],
        { stdio: "ignore" },
      );
      children.push(hostSidecarProc);
      writeSidecarPidFile({
        pidPath: path.join(targetDir, ".sidecar.pid"),
        pid: hostSidecarProc.pid,
        startedAt: Date.now(),
        execPath: pwshExe,
      });

      const hostUpdateRes = runPowershellInstaller("powershell.exe", fixturePs1, [
        "-TargetDir",
        targetDir,
      ]);
      assert.equal(hostUpdateRes.status, 0, hostUpdateRes.stderr);
      assert.equal(
        await waitExit(hostSidecarProc),
        true,
        "non-node host binary running main.mjs must be restarted",
      );
      assertBilingualBlocks(
        hostUpdateRes.stdout,
        [
          /已更新 "Git Graph"/,
          new RegExp(
            `已自动重启运行中的 "Git Graph" Sidecar（PID ${hostSidecarProc.pid}）`,
          ),
        ],
        [
          /Updated 'Git Graph'/,
          new RegExp(
            `Automatically restarted the running "Git Graph" sidecar \\(PID ${hostSidecarProc.pid}\\)`,
          ),
        ],
      );

      const unrelatedHostProc = spawn(
        pwshExe,
        ["-NoProfile", "-Command", "Start-Sleep -Seconds 30"],
        { stdio: "ignore" },
      );
      children.push(unrelatedHostProc);
      writeSidecarPidFile({
        pidPath: path.join(targetDir, ".sidecar.pid"),
        pid: unrelatedHostProc.pid,
        startedAt: Date.now(),
        execPath: pwshExe,
      });

      const unrelatedRes = runPowershellInstaller("powershell.exe", fixturePs1, [
        "-TargetDir",
        targetDir,
      ]);
      assert.equal(unrelatedRes.status, 0, unrelatedRes.stderr);
      assert.equal(
        unrelatedHostProc.exitCode,
        null,
        "non-node host binary without main.mjs/sidecar_sdk in command line must never be killed",
      );
      assertBilingualBlocks(
        unrelatedRes.stdout,
        [/已更新 "Git Graph"/, /先关闭再重新开启 "Git Graph"/],
        [/Updated 'Git Graph'/, /toggle "Git Graph" off and back on/],
      );
      unrelatedHostProc.kill();

      // 3. 卸载时应先停止运行中的 Sidecar，再安全删除目标目录
      const proc3 = spawnDummyNode();
      children.push(proc3);
      writeSidecarPidFile({
        pidPath: path.join(targetDir, ".sidecar.pid"),
        pid: proc3.pid,
        startedAt: Date.now(),
      });

      const uninstallRes = runPowershellInstaller(
        "powershell.exe",
        fixturePs1,
        ["-TargetDir", targetDir, "-Uninstall"],
      );
      assert.equal(uninstallRes.status, 0, uninstallRes.stderr);
      assert.equal(
        await waitExit(proc3),
        true,
        "running sidecar must be stopped on -Uninstall",
      );
      assert.equal(fs.existsSync(targetDir), false);
      assertBilingualBlocks(
        uninstallRes.stdout,
        [
          new RegExp(`已停止运行中的 "Git Graph" Sidecar（PID ${proc3.pid}）`),
          /已卸载 "Git Graph"/,
        ],
        [
          new RegExp(
            `Stopped running 'Git Graph' sidecar \\(PID ${proc3.pid}\\)`,
          ),
          /Uninstalled 'Git Graph'/,
        ],
      );
    } finally {
      for (const child of children) {
        if (child.exitCode === null) {
          try {
            child.kill();
          } catch {
            // 忽略已退出进程
          }
        }
      }
      cleanupTempDir(tempRoot);
    }
  },
);

test("Sidecar backend self-reload watcher debounces, tracks add/delete, and installEpipeGuard handles all error channels safely", async () => {
  const watched = collectBackendReloadWatchFiles();
  assert.ok(watched.some((filePath) => filePath.endsWith("plugin.json")));
  assert.ok(watched.some((filePath) => filePath.endsWith("sidecar.json")));
  assert.ok(watched.some((filePath) => filePath.endsWith("main.mjs")));
  assert.ok(watched.some((filePath) => filePath.endsWith("sdk.mjs")));
  assert.ok(watched.some((filePath) => filePath.endsWith("public-bundle.mjs")));
  assert.ok(watched.some((filePath) => filePath.includes(`${path.sep}backend${path.sep}`)));
  assert.equal(
    watched.some((filePath) => filePath.includes(`${path.sep}public${path.sep}`)),
    false,
    "前端 public/* 已有内存热重编，不应纳入进程重启监听",
  );

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ag_gw_reload_"));
  const stopHandles = [];
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    // 1. 验证真实防抖：未满 settleMs 不提前触发，连续写入重置计时，稳定满 settleMs 后触发一次
    const debounceTarget = path.join(tempRoot, "debounce.mjs");
    fs.writeFileSync(debounceTarget, "export const v = 1;\n", "utf8");
    let debounceFired = 0;
    stopHandles.push(
      startSelfReloadWatcher(
        [debounceTarget],
        () => {
          debounceFired += 1;
        },
        { pollIntervalMs: 30, settleMs: 180 },
      ),
    );

    await wait(90);
    assert.equal(debounceFired, 0);

    fs.writeFileSync(debounceTarget, "export const v = 2;\n", "utf8");
    await wait(90);
    assert.equal(debounceFired, 0, "写入后未满 settleMs 不得提前触发");

    // 连续写入应重置防抖计时，再等 90ms 仍不应触发
    fs.writeFileSync(debounceTarget, "export const v = 3;\n", "utf8");
    await wait(90);
    assert.equal(debounceFired, 0, "连续写入重置防抖窗口后仍不应提前触发");

    await wait(220);
    assert.equal(debounceFired, 1, "文件稳定超过 settleMs 后应触发一次");

    // 2. 验证静态清单下单个文件被删除不会令自重载静默失效
    const keepFile = path.join(tempRoot, "keep.mjs");
    const removedFile = path.join(tempRoot, "deprecated.mjs");
    fs.writeFileSync(keepFile, "export const a = 1;\n", "utf8");
    fs.writeFileSync(removedFile, "export const b = 1;\n", "utf8");
    let deleteFired = 0;
    stopHandles.push(
      startSelfReloadWatcher(
        [keepFile, removedFile],
        () => {
          deleteFired += 1;
        },
        { pollIntervalMs: 30, settleMs: 80 },
      ),
    );
    fs.unlinkSync(removedFile);
    fs.writeFileSync(keepFile, "export const a = 2;\n", "utf8");
    await wait(240);
    assert.equal(deleteFired, 1, "删除被监听文件后自重载仍应正常触发");

    // 3. 验证动态清单函数能感知 backend/ 下新增模块文件
    const mockRoot = path.join(tempRoot, "plugin");
    const mockPanelDir = path.join(mockRoot, "sidecars", "panel");
    const mockBackendDir = path.join(mockPanelDir, "backend");
    fs.mkdirSync(mockBackendDir, { recursive: true });
    for (const filePath of [
      path.join(mockRoot, "plugin.json"),
      path.join(mockPanelDir, "sidecar.json"),
      path.join(mockPanelDir, "main.mjs"),
      path.join(mockPanelDir, "sdk.mjs"),
      path.join(mockPanelDir, "public-bundle.mjs"),
      path.join(mockBackendDir, "existing.mjs"),
    ]) {
      fs.writeFileSync(filePath, "1\n", "utf8");
    }
    let dynamicFired = 0;
    stopHandles.push(
      startSelfReloadWatcher(
        () => collectBackendReloadWatchFiles(mockPanelDir, mockRoot),
        () => {
          dynamicFired += 1;
        },
        { pollIntervalMs: 30, settleMs: 80 },
      ),
    );
    await wait(90);
    assert.equal(dynamicFired, 0);
    fs.writeFileSync(path.join(mockBackendDir, "added.mjs"), "2\n", "utf8");
    await wait(240);
    assert.equal(dynamicFired, 1, "动态清单应能感知 backend/ 下新增的 .mjs 文件");

    // 4. 验证 installEpipeGuard 忽略全通道 EPIPE，并对 stderr/stdout/unhandledRejection 非 EPIPE 仅触发一次且无重入循环
    const mainUrl = new URL("../../sidecars/panel/main.mjs", import.meta.url).href;
    const runGuardScript = (snippet) =>
      spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { installEpipeGuard } from ${JSON.stringify(mainUrl)};\n${snippet}`,
        ],
        { encoding: "utf8" },
      );

    const stderrGuardCheck = runGuardScript(`
      const calls = [];
      installEpipeGuard((error) => { calls.push(error?.message ?? String(error)); });
      const epipe = Object.assign(new Error('broken pipe'), { code: 'EPIPE' });
      process.stdout.emit('error', epipe);
      process.stderr.emit('error', epipe);
      process.emit('uncaughtException', epipe);
      process.emit('unhandledRejection', epipe);
      if (calls.length !== 0) process.exit(2);

      // 模拟 stderr 损坏后再次写入持续抛出 EBADF，验证无连锁重入
      let cascade = 0;
      process.stderr.write = () => {
        cascade += 1;
        if (cascade <= 3) {
          queueMicrotask(() => process.stderr.emit('error', Object.assign(new Error('cascade-' + cascade), { code: 'EBADF' })));
        }
        return true;
      };
      process.stderr.emit('error', Object.assign(new Error('initial-ebadf'), { code: 'EBADF' }));
      setTimeout(() => {
        process.exit(calls.length === 1 && calls[0] === 'initial-ebadf' ? 0 : 3);
      }, 60);
    `);
    assert.equal(stderrGuardCheck.status, 0, stderrGuardCheck.stderr);

    const stdoutNonEpipeCheck = runGuardScript(`
      let fatalCount = 0;
      installEpipeGuard(() => { fatalCount += 1; });
      process.stdout.emit('error', Object.assign(new Error('stdout-ebadf'), { code: 'EBADF' }));
      process.exit(fatalCount === 1 ? 0 : 2);
    `);
    assert.equal(stdoutNonEpipeCheck.status, 0, stdoutNonEpipeCheck.stderr);

    const rejectionNonEpipeCheck = runGuardScript(`
      let fatalCount = 0;
      installEpipeGuard(() => { fatalCount += 1; });
      process.emit('unhandledRejection', new Error('real-rejection'));
      process.exit(fatalCount === 1 ? 0 : 2);
    `);
    assert.equal(rejectionNonEpipeCheck.status, 0, rejectionNonEpipeCheck.stderr);
  } finally {
    for (const stop of stopHandles) {
      stop();
    }
    cleanupTempDir(tempRoot);
  }
});
