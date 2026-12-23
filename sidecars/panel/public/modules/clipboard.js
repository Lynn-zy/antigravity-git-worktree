/**
 * 剪贴板写入工具：优先使用 Clipboard API，在侧栏沙箱 iframe 受限时回退到临时 textarea 复制。
 */

/**
 * 将纯文本写入系统剪贴板。
 *
 * @param {string} text 待复制文本
 * @param {Document} [doc=document] 当前文档对象（用于读取默认视图与挂载回退节点）
 * @returns {Promise<boolean>} 是否复制成功（写入系统剪贴板，回退路径会短暂挂载并移除临时 textarea）
 */
export const copyTextWithFallback = async (text, doc = document) => {
  const win = doc?.defaultView ?? globalThis;
  try {
    if (win?.navigator?.clipboard?.writeText) {
      await win.navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // sandbox iframe 下 Clipboard API 可能受限，回退到临时 textarea 复制
  }
  try {
    const helper = doc.createElement('textarea');
    helper.value = text;
    helper.setAttribute('readonly', 'true');
    helper.style.position = 'fixed';
    helper.style.opacity = '0';
    helper.style.pointerEvents = 'none';
    doc.body.append(helper);
    helper.select();
    const ok = doc.execCommand('copy');
    helper.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
};
