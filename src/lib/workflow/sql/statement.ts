/**
 * SQL 节点的语句检查。前半是 OA 自身库，后半是外部数据库；参数都只能写成 :名称，由数据库绑定。
 *
 * OA 自身库：只放行单条 SELECT 或 WITH … SELECT，只能读 oa-tables.ts 里的表。
 * 敏感数据从不进入执行语句的子进程，这里是第二道，也用来得出要装入哪些表。
 * 按 SQLite 的词法切分后逐个检查，认不出的写法一律拒绝：不接受注释、加引号的标识符、带库名的表和清单外的函数。
 * 列名不在这里查，写错或未开放的列由 SQLite 报「no such column」。
 */
import { MAX_STATEMENT_LENGTH } from "../sql-node-shared";
import { MODEL_ACCESS, isOaTable, type OaTableName } from "./oa-tables";

export class SqlStatementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SqlStatementError";
  }
}

export type OaStatement = { sql: string; tables: OaTableName[]; params: string[] };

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

/** at：在原文里的位置 */
type Token = { type: (typeof TOKEN_TYPES)[number]; text: string; at: number };

// SQLite 把 0x80 以上的字符都当作标识符的一部分；BOM 是例外，在开头时算空白，所以单独拒绝
// 捕获组的顺序与 TOKEN_TYPES 相同
const TOKEN_TYPES = ["word", "number", "string", "param", "op", "quoted"] as const;
const TOKEN = /[ \t\n\f\r]+|([A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)|(0[xX][\da-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)|('(?:[^']|'')*')|(:[A-Za-z_]\w{0,63})|([-+*/%<>=!|&~(),.;])/y;

function tokenize(sql: string, pattern: RegExp = TOKEN, problemOf: (char: string) => string = problemAt): Token[] {
  if (sql.length > MAX_STATEMENT_LENGTH) throw new SqlStatementError(`SQL 语句不能超过 ${MAX_STATEMENT_LENGTH.toLocaleString("en-US")} 个字符`);
  if (sql.includes("{{")) throw new SqlStatementError("不能把变量拼进语句，请用 :参数名 绑定");
  if (/[\0-\x08\x0b\x0e-\x1f\x7f\ufeff]/.test(sql)) throw new SqlStatementError("语句里有不可见的控制字符");
  const tokens: Token[] = [];
  let at = 0;
  let glued = false;
  while (at < sql.length) {
    if (sql.startsWith("--", at) || sql.startsWith("/*", at)) throw new SqlStatementError("语句里不能写注释");
    pattern.lastIndex = at;
    const m = pattern.exec(sql);
    if (!m) throw new SqlStatementError(problemOf(sql[at]));
    at = pattern.lastIndex;
    const type = TOKEN_TYPES.find((_, i) => m[i + 1] !== undefined);
    if (glued && (type === "word" || type === "number")) throw new SqlStatementError(`「${m[0]}」前面缺少空格`);
    glued = type === "number" || type === "param";
    if (type) tokens.push({ type, text: type === "word" ? m[0].toLowerCase() : m[0], at: m.index });
  }
  return tokens;
}

/** 去掉末尾的分号，并确认只有一条语句。返回不含分号的原文 */
function singleStatement(source: string, tokens: Token[]): string {
  const ended = tokens.at(-1)?.text === ";" ? tokens.pop() : undefined;
  if (!tokens.length) throw new SqlStatementError("请填写 SQL 语句");
  if (tokens.some((t) => t.type === "op" && t.text === ";")) throw new SqlStatementError("只能写一条语句");
  return ended ? source.slice(0, ended.at) : source;
}

const paramNames = (tokens: readonly Token[]) => [...new Set(tokens.filter((t) => t.type === "param").map((t) => t.text.slice(1)))];

function problemAt(char: string): string {
  if ('"[`]'.includes(char)) return "表名和列名不能加引号或方括号，请直接写名称";
  if (char === "'") return "文本缺少结尾的单引号";
  if ("?@$:#".includes(char)) return "参数只能写成 :参数名";
  return `语句里不能使用字符「${char}」`;
}

/** 检查并给出要用的表与参数名；不符合时抛 SqlStatementError */
export function parseOaStatement(source: string): OaStatement {
  const tokens = tokenize(source);
  const sql = singleStatement(source, tokens).trim();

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
    sql,
    tables: [...refs].filter(isOaTable),
    params: paramNames(tokens),
  };
}

/** 参数与给出的值对不上时的说明；没有问题为 null */
export function paramsProblem(params: readonly string[], given: readonly string[]): string | null {
  const missing = params.find((p) => !given.includes(p));
  if (missing) return `参数 :${missing} 还没有绑定`;
  const extra = given.find((p) => !params.includes(p));
  return extra === undefined ? null : `语句里没有参数 :${extra}`;
}

// ───────────── 外部数据库 ─────────────

export type SqlAccessMode = "READ_ONLY" | "READ_WRITE";
export type SqlDialect = "postgres" | "mysql" | "sqlite";
/** slots：每个 :参数 在 sql 里的位置 */
export type ExternalStatement = { sql: string; write: boolean; params: string[]; slots: { name: string; at: number }[] };

/**
 * 三种数据库的词法不同，同一段文字在这里和在数据库里断句不一样，就能把语句藏进引号。所以有分歧的写法一律拒绝：
 * 引号里的反斜杠（MySQL 当转义，另两种不当）、$$ 引号、# 注释；反引号与方括号只在含义确定的数据库里接受。
 */
const EXTERNAL_BASE = String.raw`[ \t\n\f\r]+|([A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)|(0[xX][\da-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)|('(?:[^'\\]|'')*')|(:[A-Za-z_]\w{0,63})`;
const DOUBLE_QUOTED = String.raw`"(?:[^"\\]|"")*"`;
const BACKTICK = String.raw`\x60(?:[^\x60\\]|\x60\x60)*\x60`;
const externalToken = (ops: string, quoted: string) => new RegExp(`${EXTERNAL_BASE}|(${ops})|(${quoted})`, "y");
const EXTERNAL_TOKENS: Record<SqlDialect | "any", RegExp> = {
  postgres: externalToken(String.raw`::|@>|<@|[-+*/%<>=!|&~^(),.;[\]]`, DOUBLE_QUOTED),
  mysql: externalToken("[-+*/%<>=!|&~^(),.;]", `${DOUBLE_QUOTED}|${BACKTICK}`),
  sqlite: externalToken("[-+*/%<>=!|&~(),.;]", `${DOUBLE_QUOTED}|${BACKTICK}`),
  any: externalToken("[-+*/%<>=!|&~(),.;]", DOUBLE_QUOTED),
};

/** 在哪里出现都不行，要当列名用时加引号 */
const EXTERNAL_FORBIDDEN = words("drop alter create truncate rename grant revoke attach detach copy pragma vacuum reindex merge infile outfile dumpfile load_file load_extension");
/** 能读写服务器文件、连到别处或把文本当语句执行的函数 */
const DANGEROUS_CALL = /^(load_file|load_extension|readfile|writefile|edit|set_config|pg_(read|ls|stat|file)_\w+|lo_\w+|dblink\w*|(query|cursor|table|schema|database)_to_xml\w*)$/;
const DML = words("insert update delete");
const VERBS = words("select insert update delete values table replace");

function externalProblem(char: string): string {
  if (char === "'" || char === '"') return "引号没有成对，或引号里有反斜杠；特殊内容请用 :参数名 绑定";
  if ("?@$:#".includes(char)) return "参数只能写成 :参数名，语句里不能写注释";
  if (char === "\x60" || char === "[" || char === "]") return "这种数据库不能用反引号或方括号";
  return `语句里不能使用字符「${char}」`;
}

/** 一层括号里的内容。verb：这一层是查询或写入时的开头关键字 */
type Group = { verb: string | null; withClause: boolean; first: boolean; into: boolean; where: boolean };
const newGroup = (): Group => ({ verb: null, withClause: false, first: true, into: false, where: false });

/**
 * 检查一条查询或写入外部数据库的语句，不符合时抛 SqlStatementError。不给 dialect 时只接受三种数据库含义相同的写法。
 * 这不能代替数据库账号的权限：自定义函数和触发器有没有副作用，这里看不出来。
 */
export function validateExternalStatement(source: string, accessMode: SqlAccessMode, dialect?: SqlDialect): ExternalStatement {
  const tokens = tokenize(source, EXTERNAL_TOKENS[dialect ?? "any"], externalProblem);
  const sql = singleStatement(source, tokens);
  const groups = [newGroup()];
  let write = false;

  const close = ({ verb, where }: Group) => {
    if ((verb === "update" || verb === "delete") && !where) throw new SqlStatementError("UPDATE 和 DELETE 必须带 WHERE");
  };
  for (const [i, { type, text }] of tokens.entries()) {
    const group = groups.at(-1)!;
    const { first } = group;
    group.first = false;
    if (type === "op" && text === "(") groups.push(newGroup());
    else if (type === "op" && text === ")") {
      close(group);
      groups.pop();
      if (!groups.length) throw new SqlStatementError("括号不成对");
    } else if (type === "word" || type === "quoted") {
      const name = type === "word" ? text : text.slice(1, -1).toLowerCase();
      if (tokens[i + 1]?.text === "(" && DANGEROUS_CALL.test(name)) throw new SqlStatementError(`不能使用函数「${name}」`);
      if (type === "word") checkWord(text, group, first);
    }
  }
  if (groups.length > 1) throw new SqlStatementError("括号不成对");
  close(groups[0]);
  const { verb } = groups[0];
  if (verb !== "select" && !(accessMode === "READ_WRITE" && verb && DML.has(verb))) {
    throw new SqlStatementError(accessMode === "READ_WRITE" ? "只能写一条 SELECT、INSERT、UPDATE 或 DELETE 语句" : "这个数据库只允许查询，请写一条 SELECT 语句");
  }

  function checkWord(word: string, group: Group, first: boolean) {
    if (EXTERNAL_FORBIDDEN.has(word) || word.startsWith("pragma_")) throw new SqlStatementError(`不能使用「${word}」；如果是列名，请加引号`);
    if (DML.has(word)) {
      if (accessMode === "READ_ONLY") throw new SqlStatementError(`这个数据库只允许查询，不能使用 ${word.toUpperCase()}`);
      write = true;
    }
    if (first && word === "with") group.withClause = true;
    else if (VERBS.has(word) && (first || (group.withClause && !group.verb))) group.verb = word;
    else if (word === "where") group.where = true;
    else if (word === "into") {
      // SELECT … INTO 会建表或写服务器文件
      if (group.verb !== "insert" || group.into) throw new SqlStatementError("INTO 只能用在 INSERT INTO 里");
      group.into = true;
    }
  }

  return { sql, write, params: paramNames(tokens), slots: tokens.filter((t) => t.type === "param").map((t) => ({ name: t.text.slice(1), at: t.at })) };
}

/** 语句是查询还是写入。只看语句，不知道是哪种数据库；看不懂的按写入处理 */
export function statementEffect(source: string): "read" | "write" {
  const parsed = (["postgres", "mysql", "sqlite"] as const).flatMap((dialect) => {
    try {
      return validateExternalStatement(source, "READ_WRITE", dialect);
    } catch (e) {
      if (e instanceof SqlStatementError) return [];
      throw e;
    }
  });
  return parsed.length && parsed.every((s) => !s.write) ? "read" : "write";
}

const isScalar = (v: unknown) => v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));

/** 把 :参数 换成数据库自己的占位符，值单独交给驱动，从不拼进语句 */
export function bindStatement({ sql, params, slots }: ExternalStatement, dialect: SqlDialect, given: Record<string, unknown>): { sql: string; values: unknown[] } {
  const problem = paramsProblem(params, Object.keys(given));
  if (problem) throw new SqlStatementError(problem);
  for (const name of params) {
    const v = given[name];
    if (isScalar(v) || (dialect === "postgres" && Array.isArray(v) && v.every(isScalar))) continue;
    throw new SqlStatementError(`参数 :${name} 只能是文本、数字、是否或空值${dialect === "postgres" ? "，或由它们组成的数组" : ""}`);
  }
  let out = "";
  let from = 0;
  for (const { name, at } of slots) {
    out += sql.slice(from, at) + (dialect === "postgres" ? `$${params.indexOf(name) + 1}` : "?");
    from = at + name.length + 1;
  }
  return { sql: (out + sql.slice(from)).trim(), values: (dialect === "postgres" ? params : slots.map((s) => s.name)).map((name) => given[name]) };
}
