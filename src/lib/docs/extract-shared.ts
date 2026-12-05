/**
 * .doc / .docx 转换共用的启发式规则：没有使用标题样式、只是放大字号加粗的标题，
 * 以及手打的「• 」「1<Tab>」列表前缀（Pages、文本编辑、WPS 等导出的文档常见）。
 */

export const BULLET_PREFIX = /^[\t ]*[•·●○◦▪■◆◇►▶➢✓\-–*][\t ]+/;
export const NUMBER_PREFIX = /^[\t ]*(?:\d{1,3}|[a-zA-Z]|[ivxIVX]{1,4}|[一二三四五六七八九十]{1,3})[.)、．]?\t[\t ]*/;

/** 段落字号与正文字号之比 → 标题级别；正文较长（> 80 字）的段落不当标题 */
export function sizeHeading(ratio: number, bold: boolean, textLength: number): 1 | 2 | 3 | null {
  if (!Number.isFinite(ratio) || textLength > 80) return null;
  if (ratio >= 1.6) return 1;
  if (ratio >= 1.3) return 2;
  if (ratio >= 1.15 && bold) return 3;
  return null;
}

/** 按字符数取出现最多的字号作为正文字号 */
export function dominantSize(counts: Map<number, number>): number | null {
  let best: number | null = null;
  let max = 0;
  for (const [size, n] of counts) {
    if (n > max) {
      max = n;
      best = size;
    }
  }
  return best;
}
