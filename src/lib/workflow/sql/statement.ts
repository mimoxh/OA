/**
 * 检查查询 OA 自身库的语句：只放行单条 SELECT 或 WITH … SELECT，只能读 oa-tables.ts 里的表。
 *
 * 敏感数据从不进入执行语句的子进程，这里是第二道，也用来得出要装入哪些表。
 * 按 SQLite 的词法切分后逐个检查，认不出的写法一律拒绝：不接受注释、加引号的标识符、带库名的表和清单外的函数。
 * 列名不在这里查，写错或未开放的列由 SQLite 报「no such column」。
 */
import { MODEL_ACCESS, isOaTable, type OaTableName } from "./oa-tables";

export class SqlStatementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SqlStatementError";
  }
}

export type OaStatement = { sql: string; tables: OaTableName[]; params: string[] };

export const MAX_STATEMENT_LENGTH = 20_000;
const MAX_DEPTH = 64;

const words = (s: string): ReadonlySet<string> => new Set(s.split(" "));
const FORBIDDEN_WORDS = words("insert update delete drop alter create attach detach pragma vacuum reindex analyze explain begin commit rollback savepoint release returning load_extension");
/** 后面可以直接跟括号的关键字 */
const BEFORE_PAREN = words("select distinct all from join where on using and or not in is like glob between case when then else exists union intersect except values having by limit offset over filter as materialized");
const FUNCTIONS = words(
  "abs avg ceil ceiling char coalesce concat concat_ws count cume_dist date datetime dense_rank exp first_value floor format group_concat hex ifnull iif instr json_array json_extract json_group_array json_group_object json_object json_valid julianday lag last_value lead length ln log log10 log2 lower ltrim max min mod nth_value ntile nullif percent_rank pow power printf quote rank replace round row_number rtrim sign sqrt strftime string_agg substr substring sum time timediff total trim trunc typeof unicode unixepoch upper cast",
);
/** 到这里 FROM 的表清单就结束了，后面的逗号不再引出表 */
const AFTER_FROM = words("select where group order having limit window union intersect except");
const MODEL_NAMES: ReadonlySet<string> = new Set(Object.keys(MODEL_ACCESS).map((m) => m.toLowerCase()));

type Token = { type: (typeof TOKEN_TYPES)[number]; text: string };

// SQLite 把 0x80 以上的字符都当作标识符的一部分；BOM 是例外，在开头时算空白，所以单独拒绝
// 捕获组的顺序与 TOKEN_TYPES 相同
const TOKEN_TYPES = ["word", "number", "string", "param", "op"] as const;
const TOKEN = /[ \t\n\f\r]+|([A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)|(0[xX][\da-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)|('(?:[^']|'')*')|(:[A-Za-z_]\w{0,63})|([-+*/%<>=!|&~(),.;])/y;

function tokenize(sql: string): Token[] {
  if (sql.length > MAX_STATEMENT_LENGTH) throw new SqlStatementError(`SQL 语句不能超过 ${MAX_STATEMENT_LENGTH.toLocaleString("en-US")} 个字符`);
  if (sql.includes("{{")) throw new SqlStatementError("不能把变量拼进语句，请用 :参数名 绑定");
  if (/[\0-\x08\x0b\x0e-\x1f\x7f\ufeff]/.test(sql)) throw new SqlStatementError("语句里有不可见的控制字符");
  const tokens: Token[] = [];
  let at = 0;
  let glued = false;
  while (at < sql.length) {
    if (sql.startsWith("--", at) || sql.startsWith("/*", at)) throw new SqlStatementError("语句里不能写注释");
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(sql);
    if (!m) throw new SqlStatementError(problemAt(sql[at]));
    at = TOKEN.lastIndex;
    const type = TOKEN_TYPES.find((_, i) => m[i + 1] !== undefined);
    if (glued && (type === "word" || type === "number")) throw new SqlStatementError(`「${m[0]}」前面缺少空格`);
    glued = type === "number" || type === "param";
    if (type) tokens.push({ type, text: type === "word" ? m[0].toLowerCase() : m[0] });
  }
  return tokens;
}

function problemAt(char: string): string {
  if ('"[`]'.includes(char)) return "表名和列名不能加引号或方括号，请直接写名称";
  if (char === "'") return "文本缺少结尾的单引号";
  if ("?@$:#".includes(char)) return "参数只能写成 :参数名";
  return `语句里不能使用字符「${char}」`;
}

/** 检查并给出要用的表与参数名；不符合时抛 SqlStatementError */
export function parseOaStatement(source: string): OaStatement {
  const tokens = tokenize(source);
  const ended = tokens.at(-1)?.text === ";";
  if (ended) tokens.pop();
  if (!tokens.length) throw new SqlStatementError("请填写 SQL 语句");
  if (tokens.some((t) => t.type === "op" && t.text === ";")) throw new SqlStatementError("只能写一条语句");

  let pos = 0;
  const refs = new Set<string>();
  const ctes = new Set<string>();
  const peek = (offset = 0): string | undefined => tokens[pos + offset]?.text;
  const isWord = (offset = 0) => tokens[pos + offset]?.type === "word";
  const take = (text: string) => {
    if (peek() !== text) throw new SqlStatementError(pos < tokens.length ? `「${peek()}」附近的写法不正确` : "语句不完整");
    pos++;
  };

  /** WITH 的各个子查询；结束时停在主查询上 */
  function withClause(depth: number) {
    take("with");
    if (peek() === "recursive") pos++;
    do {
      if (peek() === ",") pos++;
      const name = peek() ?? "";
      if (!isWord()) take("子查询名称");
      if (isOaTable(name) || MODEL_NAMES.has(name) || /^(sqlite|pragma)_/.test(name)) throw new SqlStatementError(`WITH 里的名称「${name}」与系统里的表同名，请换一个`);
      ctes.add(name);
      pos++;
      if (peek() === "(") {
        pos++;
        while (isWord() || peek() === ",") pos++;
        take(")");
      }
      take("as");
      if (peek() === "not") pos++;
      if (peek() === "materialized") pos++;
      take("(");
      query(depth + 1);
      take(")");
    } while (peek() === ",");
  }

  /** 一个查询，到右括号或结尾为止 */
  function query(depth: number) {
    if (peek() === "with") withClause(depth);
    if (peek() !== "select" && !(depth > 0 && peek() === "values")) throw new SqlStatementError("只能写一条 SELECT 查询，或 WITH … SELECT");
    scan(depth, false);
  }

  /** table：接下来应是一张表 */
  function scan(depth: number, table: boolean) {
    if (depth > MAX_DEPTH) throw new SqlStatementError("语句嵌套过深");
    let from = table;
    for (; pos < tokens.length && peek() !== ")"; ) {
      const { type, text } = tokens[pos];
      const isQuery = ["select", "with", "values"].includes(peek(1) ?? "");
      if (text === "(" && type === "op") {
        pos++;
        if (isQuery) query(depth + 1);
        else scan(depth + 1, table);
        take(")");
        table = false;
        continue;
      }
      pos++;
      if (table) {
        if (type !== "word" || peek() === "." || peek() === "(") throw new SqlStatementError(`「${text}」不能作为表使用，请直接写表名，如 oa_customer`);
        refs.add(text);
        table = false;
      } else if (type === "word") {
        checkWord(text);
        if (text === "from" || text === "join") from = table = true;
        else if (AFTER_FROM.has(text)) from = false;
        else if (text === "in" && peek() !== "(") throw new SqlStatementError("IN 后面要用括号");
      } else if (text === "," && type === "op") table = from;
    }
    if (table) throw new SqlStatementError("FROM 或 JOIN 后面缺少表名");
  }

  function checkWord(word: string) {
    const call = peek() === "(";
    if (FORBIDDEN_WORDS.has(word) || /^(sqlite|pragma)_/.test(word) || (word === "replace" && !call)) throw new SqlStatementError(`不能使用「${word}」，这里只接受查询`);
    if (word === "with") throw new SqlStatementError("WITH 只能写在查询开头");
    if (call && !BEFORE_PAREN.has(word) && !FUNCTIONS.has(word)) throw new SqlStatementError(`不能使用函数「${word}」`);
  }

  query(0);
  if (pos < tokens.length) throw new SqlStatementError("括号不成对");
  for (const name of refs) if (!isOaTable(name) && !ctes.has(name)) throw new SqlStatementError(`「${name}」不在可查询的业务表里`);

  return {
    sql: ended ? source.trimEnd().slice(0, -1).trim() : source.trim(),
    tables: [...refs].filter(isOaTable),
    params: [...new Set(tokens.filter((t) => t.type === "param").map((t) => t.text.slice(1)))],
  };
}
