/**
 * 工作流表达式：手写词法与解析，按语法树求值，不生成也不执行代码。
 *
 * 语法：文本 / 数字 / 列表 / 对象字面量、nodes.<节点id>.<字段>、loops.<循环id>.<变量>、下标、四则与取余、比较、逻辑、三元、白名单函数。
 * default(值, 备用) 在值不存在或为 null 时取备用。map / filter(列表, x => 表达式) 是仅有的能写 => 的地方。类型严格，文本与数字不会自动转换。
 */
export { ExpressionError, type Expr, type ExpressionErrorCode } from "./ast";
export { checkExpression, type CheckIssue, type ExpressionScope, type RefResult } from "./check";
export { functionUsages } from "./functions";
export { evaluateExpression, type ExpressionContext } from "./evaluate";
export { parseExpression } from "./parser";
export { parseTemplate, renderTemplate, type TemplatePart } from "./template";
