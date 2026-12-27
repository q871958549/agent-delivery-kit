import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join, posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ZERO_SHA_RE = /^0+$/
const SHA40_RE = /^[a-f0-9]{40}$/i
const MIGRATION_ROOT = (
  process.env.EF_MIGRATION_ROOT ||
  'src/Acme.EntityFrameworkCore/Migrations'
)
  .replace(/\\/g, '/')
  .replace(/\/+$/, '')
const MAIN_MIGRATION_FILE_RE = /^(\d{14})_[^/]+\.cs$/

export const REGISTERED_MIGRATION_CONTEXTS = Object.freeze({
  [MIGRATION_ROOT]: 'Host',
  [`${MIGRATION_ROOT}/Platform`]: 'Platform',
  [`${MIGRATION_ROOT}/Hr`]: 'Hr',
  [`${MIGRATION_ROOT}/Project`]: 'Project',
  [`${MIGRATION_ROOT}/Query`]: 'Query',
  [`${MIGRATION_ROOT}/Admin`]: 'Admin',
  [`${MIGRATION_ROOT}/Quality`]: 'Quality',
  [`${MIGRATION_ROOT}/Sales`]: 'Sales',
})

/**
 * Advance index past a C# string/char literal or comment starting at `index`.
 * Returns the index immediately after the token, or -1 if unterminated.
 * @param {string} src
 * @param {number} index
 * @returns {number}
 */
export function skipCSharpLiteralOrComment(src, index) {
  const len = src.length
  const ch = src[index]
  const next = src[index + 1]

  // Line comment: //...
  if (ch === '/' && next === '/') {
    let i = index + 2
    while (i < len && src[i] !== '\n') i += 1
    return i
  }

  // Block comment: /*...*/
  if (ch === '/' && next === '*') {
    let i = index + 2
    while (i + 1 < len) {
      if (src[i] === '*' && src[i + 1] === '/') return i + 2
      i += 1
    }
    return -1
  }

  // Raw string literal: """...""" (3 or more quotes)
  if (ch === '"' && next === '"' && src[index + 2] === '"') {
    let quoteCount = 0
    while (index + quoteCount < len && src[index + quoteCount] === '"') {
      quoteCount += 1
    }
    let i = index + quoteCount
    const closing = '"'.repeat(quoteCount)
    const closeIdx = src.indexOf(closing, i)
    if (closeIdx < 0) return -1
    return closeIdx + quoteCount
  }

  // Verbatim string: @"..." or $@"..." or @$"..."
  if (
    (ch === '@' && next === '"') ||
    ((ch === '$' && next === '@' && src[index + 2] === '"') ||
      (ch === '@' && next === '$' && src[index + 2] === '"'))
  ) {
    let i = ch === '@' && next === '"' ? index + 2 : index + 3
    while (i < len) {
      if (src[i] === '"') {
        if (src[i + 1] === '"') {
          i += 2
          continue
        }
        return i + 1
      }
      i += 1
    }
    return -1
  }

  // Interpolated regular string $"..." — treat conservatively: fail-closed if braces inside
  if (ch === '$' && next === '"') {
    return -1
  }

  // Regular string: "..."
  if (ch === '"') {
    let i = index + 1
    while (i < len) {
      if (src[i] === '\\') {
        i += 2
        continue
      }
      if (src[i] === '"') return i + 1
      if (src[i] === '\n' || src[i] === '\r') return -1
      i += 1
    }
    return -1
  }

  // Char literal: '...'
  if (ch === "'") {
    let i = index + 1
    while (i < len) {
      if (src[i] === '\\') {
        i += 2
        continue
      }
      if (src[i] === "'") return i + 1
      if (src[i] === '\n' || src[i] === '\r') return -1
      i += 1
    }
    return -1
  }

  return index + 1
}

function isIgnorableStart(src, i) {
  const ch = src[i]
  const next = src[i + 1]
  return (
    (ch === '/' && (next === '/' || next === '*')) ||
    ch === '"' ||
    ch === "'" ||
    (ch === '@' && (next === '"' || (next === '$' && src[i + 2] === '"'))) ||
    (ch === '$' && (next === '"' || (next === '@' && src[i + 2] === '"')))
  )
}

function skipWhitespaceAndComments(src, start) {
  let i = start
  while (i < src.length) {
    const ch = src[i]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1
      continue
    }
    if (ch === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) {
      const nextIdx = skipCSharpLiteralOrComment(src, i)
      if (nextIdx < 0) return -1
      i = nextIdx
      continue
    }
    break
  }
  return i
}

/**
 * Find matching closing delimiter (`}` for `{`, `)` for `(`) with C# lexical awareness.
 * `openIndex` must point to the opening character.
 */
export function findBalancedClose(src, openIndex, openChar, closeChar) {
  if (src[openIndex] !== openChar) return -1
  let depth = 1
  let i = openIndex + 1
  while (i < src.length) {
    if (isIgnorableStart(src, i)) {
      const nextIdx = skipCSharpLiteralOrComment(src, i)
      if (nextIdx < 0) return -1
      i = nextIdx
      continue
    }
    const ch = src[i]
    if (ch === openChar) {
      depth += 1
    } else if (ch === closeChar) {
      depth -= 1
      if (depth === 0) return i
    }
    i += 1
  }
  return -1
}

/**
 * Extract `protected override void Up(MigrationBuilder <paramName>) { ... }` body.
 * Fails closed if zero or multiple Up methods exist or delimiters cannot be balanced.
 */
export function extractMigrationUpMethod(csharpSource) {
  const src = String(csharpSource || '').replace(/^\uFEFF/, '')
  const sigRegex =
    /\bprotected\s+override\s+void\s+Up\s*\(\s*MigrationBuilder\s+([A-Za-z_][A-Za-z0-9_]*)\s*\)/g
  const matches = []
  let i = 0
  while (i < src.length) {
    if (isIgnorableStart(src, i)) {
      const nextIdx = skipCSharpLiteralOrComment(src, i)
      if (nextIdx < 0) {
        return { ok: false, reason: 'unterminated-literal-or-comment' }
      }
      i = nextIdx
      continue
    }
    sigRegex.lastIndex = i
    const match = sigRegex.exec(src)
    if (match && match.index === i) {
      matches.push({
        builderParam: match[1],
        afterSigIndex: i + match[0].length,
      })
      i += match[0].length
      continue
    }
    i += 1
  }

  if (matches.length !== 1) {
    return {
      ok: false,
      reason:
        matches.length === 0
          ? 'missing-up-method'
          : 'multiple-up-methods',
    }
  }

  const { builderParam, afterSigIndex } = matches[0]
  const braceOpen = skipWhitespaceAndComments(src, afterSigIndex)
  if (braceOpen < 0 || src[braceOpen] !== '{') {
    return { ok: false, reason: 'up-method-not-block-body' }
  }
  const braceClose = findBalancedClose(src, braceOpen, '{', '}')
  if (braceClose < 0) {
    return { ok: false, reason: 'unbalanced-up-method-braces' }
  }

  return {
    ok: true,
    builderParam,
    body: src.slice(braceOpen + 1, braceClose),
  }
}

/**
 * Parse all top-level statements inside `Up(...)`. Every statement MUST be
 * `<builderParam>.<Operation>[<Generic>](...);`. Any other statement fails closed.
 */
export function parseMigrationUpOperations(upBody, builderParam = 'migrationBuilder') {
  const operations = []
  let i = 0
  const escapedBuilder = builderParam.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const callHeadRe = new RegExp(
    `^${escapedBuilder}\\s*\\.\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*(?:<([^<>]+)>\\s*)?\\(`,
  )

  while (i < upBody.length) {
    i = skipWhitespaceAndComments(upBody, i)
    if (i < 0) {
      return { ok: false, reason: 'unterminated-comment-in-up', operations: [] }
    }
    if (i >= upBody.length) break

    const slice = upBody.slice(i)
    const headMatch = callHeadRe.exec(slice)
    if (!headMatch) {
      return {
        ok: false,
        reason: 'non-migration-builder-statement',
        snippet: slice.slice(0, 80).replace(/\s+/g, ' ').trim(),
        operations: [],
      }
    }

    const method = headMatch[1]
    const genericType = headMatch[2] ? headMatch[2].trim() : null
    const parenOpen = i + headMatch[0].length - 1
    const parenClose = findBalancedClose(upBody, parenOpen, '(', ')')
    if (parenClose < 0) {
      return { ok: false, reason: 'unbalanced-call-parens', operations: [] }
    }

    const afterParen = skipWhitespaceAndComments(upBody, parenClose + 1)
    if (afterParen < 0 || upBody[afterParen] !== ';') {
      return {
        ok: false,
        reason: 'chained-or-unterminated-statement',
        operations: [],
      }
    }

    const argsRaw = upBody.slice(parenOpen + 1, parenClose)
    const parsedArgs = splitTopLevelArguments(argsRaw)
    if (!parsedArgs.ok) {
      return { ok: false, reason: parsedArgs.reason, operations: [] }
    }

    operations.push({
      method,
      genericType,
      argsRaw,
      args: parsedArgs.args,
      namedArgs: parsedArgs.namedArgs,
    })

    i = afterParen + 1
  }

  return { ok: true, operations }
}

/**
 * Split comma-separated arguments at top paren/brace/bracket depth.
 */
export function splitTopLevelArguments(argsRaw) {
  const items = []
  let start = 0
  let paren = 0
  let brace = 0
  let bracket = 0
  let i = 0

  while (i < argsRaw.length) {
    if (isIgnorableStart(argsRaw, i)) {
      const nextIdx = skipCSharpLiteralOrComment(argsRaw, i)
      if (nextIdx < 0) {
        return { ok: false, reason: 'unterminated-literal-in-arguments' }
      }
      i = nextIdx
      continue
    }
    const ch = argsRaw[i]
    if (ch === '(') paren += 1
    else if (ch === ')') paren -= 1
    else if (ch === '{') brace += 1
    else if (ch === '}') brace -= 1
    else if (ch === '[') bracket += 1
    else if (ch === ']') bracket -= 1
    else if (ch === ',' && paren === 0 && brace === 0 && bracket === 0) {
      items.push(argsRaw.slice(start, i).trim())
      start = i + 1
    }
    if (paren < 0 || brace < 0 || bracket < 0) {
      return { ok: false, reason: 'unbalanced-nested-delimiters' }
    }
    i += 1
  }

  if (paren !== 0 || brace !== 0 || bracket !== 0) {
    return { ok: false, reason: 'unbalanced-nested-delimiters' }
  }

  const tail = argsRaw.slice(start).trim()
  if (tail) items.push(tail)

  const namedArgs = {}
  for (const item of items) {
    const namedMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([\s\S]+)$/.exec(item)
    if (namedMatch) {
      namedArgs[namedMatch[1]] = namedMatch[2].trim()
    }
  }

  return { ok: true, args: items, namedArgs }
}

/**
 * Parse a strict C# string literal (`"foo"` or `@"foo"`). Returns null if non-literal.
 */
export function parseCSharpStringLiteral(expr) {
  if (typeof expr !== 'string') return null
  const trimmed = expr.trim()
  if (trimmed.startsWith('@"') && trimmed.endsWith('"') && trimmed.length >= 3) {
    const inner = trimmed.slice(2, -1)
    // Reject if unescaped single `"` exists inside verbatim string
    const stripped = inner.replace(/""/g, '')
    if (stripped.includes('"')) return null
    return inner.replace(/""/g, '"')
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const end = skipCSharpLiteralOrComment(trimmed, 0)
      if (end !== trimmed.length) return null
      return JSON.parse(trimmed)
    } catch {
      return null
    }
  }
  return null
}

function resolveTableKey(namedArgs, tableArgName = 'table', schemaArgName = 'schema') {
  const rawTable = namedArgs[tableArgName]
  const tableName = parseCSharpStringLiteral(rawTable)
  if (!tableName) return null

  if (schemaArgName in namedArgs) {
    const rawSchema = namedArgs[schemaArgName]
    if (rawSchema === 'null') {
      return `public.${tableName}`
    }
    const schemaName = parseCSharpStringLiteral(rawSchema)
    if (!schemaName) return null
    return `${schemaName}.${tableName}`
  }

  return `public.${tableName}`
}

function parseCSharpNullableBool(expr) {
  if (typeof expr !== 'string') return null
  const trimmed = expr.trim()
  if (trimmed === 'true' || trimmed === 'false') return trimmed
  return null
}

function parseCSharpNonNegativeInt(expr) {
  if (typeof expr !== 'string') return null
  const trimmed = expr.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  return null
}

function parsePostgresStringType(typeStr) {
  if (typeof typeStr !== 'string') return null
  const norm = typeStr.trim().toLowerCase()
  if (norm === 'text') return { kind: 'text', max: Number.POSITIVE_INFINITY, raw: 'text' }
  const vc = /^(?:character\s+varying|varchar)\s*\(\s*(\d+)\s*\)$/.exec(norm)
  if (vc) return { kind: 'varchar', max: Number(vc[1]), raw: norm }
  return { kind: 'exact', max: null, raw: norm }
}

/**
 * 精准评估 AlterColumn 风险：仅放行 PostgreSQL 无锁、向后兼容的元数据放宽操作（L1）：
 *   1. 同批新建表上修改列；
 *   2. 仅将 nullable 从 false 放宽为 true（且类型/长度安全一致或同步放宽）；
 *   3. 仅扩大 varchar(M) -> varchar(N) (N >= M) 或 varchar(M) -> text（且 nullable 未由 true 收紧为 false）。
 * 其余一切变更（改类型、缩长度、true -> false 非空收紧、缺 old* 参数、含 SQL 表达式/排序规则等）一律 fail-closed 归 L2。
 */
const CONCURRENT_INDEX_SQL_RE =
  /^CREATE\s+INDEX\s+CONCURRENTLY\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+)?ON\s+(?:(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\.)?(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)(?:\s+USING\s+(?:btree|hash|gin|gist|brin))?\s*\([^;()]*(?:\([^;()]*\)[^;()]*)*\)(?:\s+INCLUDE\s*\([^;()]+\))?(?:\s+WHERE\s+[^;]+)?$/i

const UNSAFE_CONCURRENT_SQL_TOKEN_RE =
  /\b(?:DROP|ALTER|DELETE|UPDATE|INSERT|TRUNCATE|GRANT|REVOKE|EXECUTE|DO|FUNCTION|PROCEDURE|TRIGGER|SELECT|CREATE\s+(?!INDEX))\b|\$\$/i

function stripSqlCommentsAndTrailingSemi(sql) {
  let out = ''
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]
    const next = sql[i + 1]
    if (ch === '-' && next === '-') {
      i += 2
      while (i < sql.length && sql[i] !== '\n') i += 1
      out += ' '
      continue
    }
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2)
      if (end < 0) return { ok: false, reason: 'unterminated-sql-comment' }
      i = end + 2
      out += ' '
      continue
    }
    if (ch === "'") {
      let j = i + 1
      let closed = false
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") {
          j += 2
          continue
        }
        if (sql[j] === "'") {
          closed = true
          j += 1
          break
        }
        j += 1
      }
      if (!closed) return { ok: false, reason: 'unterminated-sql-string' }
      out += sql.slice(i, j)
      i = j
      continue
    }
    out += ch
    i += 1
  }
  const normalized = out.trim().replace(/;\s*$/, '').trim()
  if (normalized.includes(';')) {
    return { ok: false, reason: 'multi-statement-sql' }
  }
  return { ok: true, sql: normalized }
}

/**
 * Evaluate migrationBuilder.Sql(...) safety fail-closed:
 * Only non-unique CREATE INDEX CONCURRENTLY with explicit `suppressTransaction: true`
 * and strict single-statement syntax without subqueries or unsafe keywords qualifies as L1.
 */
function classifySqlSafety(args, namedArgs) {
  const firstPos = args[0] && !/^[A-Za-z_][A-Za-z0-9_]*\s*:/.test(args[0]) ? args[0] : undefined
  const secondPos = args[1] && !/^[A-Za-z_][A-Za-z0-9_]*\s*:/.test(args[1]) ? args[1] : undefined
  const rawSqlExpr = 'sql' in namedArgs ? namedArgs.sql : firstPos
  const literalSql = parseCSharpStringLiteral(rawSqlExpr)
  if (!literalSql || !literalSql.trim()) {
    return {
      level: 'L2',
      code: 'high-risk-op-Sql',
      message: '包含需人工审批的迁移操作 migrationBuilder.Sql(...)',
    }
  }

  const stripped = stripSqlCommentsAndTrailingSemi(literalSql)
  const preview = (stripped.ok ? stripped.sql : literalSql).replace(/\s+/g, ' ').trim()
  if (!/^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(preview)) {
    return {
      level: 'L2',
      code: 'high-risk-op-Sql',
      message: '包含需人工审批的迁移操作 migrationBuilder.Sql(...)',
    }
  }

  if (!stripped.ok) {
    return {
      level: 'L2',
      code: stripped.reason,
      message:
        stripped.reason === 'multi-statement-sql'
          ? 'migrationBuilder.Sql 包含多条 SQL 语句（分号分隔），按 fail-closed 归为 L2'
          : `migrationBuilder.Sql SQL 注释或字符串解析未闭合（${stripped.reason}），按 fail-closed 归为 L2`,
    }
  }

  const normalizedSql = preview
  if (/^CREATE\s+UNIQUE\s+INDEX\b/i.test(normalizedSql)) {
    return {
      level: 'L2',
      code: 'concurrent-unique-index',
      message: 'CREATE UNIQUE INDEX (CONCURRENTLY) 可能因存量重复数据失败并触发构建锁等待，按 fail-closed 归为 L2',
    }
  }

  if (/^CREATE\s+INDEX\b(?!\s+CONCURRENTLY\b)/i.test(normalizedSql)) {
    return {
      level: 'L2',
      code: 'non-concurrent-sql-index',
      message: 'migrationBuilder.Sql 中的非并发 CREATE INDEX 可能阻塞线上写事务，请改用 CREATE INDEX CONCURRENTLY 并显式传 suppressTransaction: true',
    }
  }

  if (/^CREATE\s+INDEX\s+CONCURRENTLY\b/i.test(normalizedSql)) {
    if (UNSAFE_CONCURRENT_SQL_TOKEN_RE.test(normalizedSql)) {
      return {
        level: 'L2',
        code: 'unsafe-sql-token',
        message: 'CREATE INDEX CONCURRENTLY 包含子查询 SELECT 或高危 SQL 关键字，按 fail-closed 归为 L2',
      }
    }
    if (!CONCURRENT_INDEX_SQL_RE.test(normalizedSql)) {
      return {
        level: 'L2',
        code: 'unsupported-concurrent-index-sql',
        message: 'CREATE INDEX CONCURRENTLY 语法超出静态白名单（table/columns/USING/INCLUDE/WHERE），按 fail-closed 归为 L2',
      }
    }
    const rawSuppressExpr = 'suppressTransaction' in namedArgs ? namedArgs.suppressTransaction : secondPos
    if (parseCSharpNullableBool(rawSuppressExpr) !== 'true') {
      return {
        level: 'L2',
        code: 'concurrent-index-missing-suppress-transaction',
        message: 'CREATE INDEX CONCURRENTLY 必须显式传入 suppressTransaction: true，否则 PostgreSQL 事务块内运行必报错',
      }
    }
    return {
      level: 'L1',
      code: 'concurrent-index-on-existing-table',
      message: '无锁并发索引 CREATE INDEX CONCURRENTLY（suppressTransaction: true），允许 L1 滚动/蓝绿零停机通道',
    }
  }

  return {
    level: 'L2',
    code: 'high-risk-op-Sql',
    message: '包含需人工审批的迁移操作 migrationBuilder.Sql(...)',
  }
}

function classifyAlterColumnSafety(namedArgs, createdTables) {
  const tableKey = resolveTableKey(namedArgs, 'table', 'schema')
  const colName = parseCSharpStringLiteral(namedArgs.name)
  if (!tableKey || !colName) {
    return {
      level: 'L2',
      code: 'dynamic-alter-column-target',
      message: 'AlterColumn 表名或列名不是静态字符串字面量，按 fail-closed 归为 L2',
      label: `${tableKey || '<dynamic>'}.${colName || '<dynamic>'}`,
    }
  }
  const label = `${tableKey}.${colName}`

  const forbiddenExprKeys = [
    'defaultValueSql',
    'computedColumnSql',
    'collation',
    'oldCollation',
    'unicode',
    'oldUnicode',
    'fixedLength',
    'oldFixedLength',
    'precision',
    'oldPrecision',
    'scale',
    'oldScale',
  ]
  for (const k of forbiddenExprKeys) {
    if (k in namedArgs) {
      return {
        level: 'L2',
        code: 'high-risk-op-AlterColumn',
        message: `AlterColumn(${label}) 包含需要重点审查的属性 ${k}，归为 L2`,
        label,
      }
    }
  }

  if (createdTables.has(tableKey)) {
    return {
      level: 'L1',
      code: 'alter-column-on-new-table',
      message: `在同批新建表 ${tableKey} 上调整列 ${colName}`,
      label,
    }
  }

  const newNullable = parseCSharpNullableBool(namedArgs.nullable)
  const oldNullable = parseCSharpNullableBool(namedArgs.oldNullable)
  const newTypeStr = parseCSharpStringLiteral(namedArgs.type)
  const oldTypeStr = parseCSharpStringLiteral(namedArgs.oldType)
  if (!newNullable || !oldNullable || !newTypeStr || !oldTypeStr) {
    return {
      level: 'L2',
      code: 'high-risk-op-AlterColumn',
      message: `AlterColumn(${label}) 缺少静态 type/oldType/nullable/oldNullable 元数据，按 fail-closed 归为 L2`,
      label,
    }
  }

  if (oldNullable === 'true' && newNullable === 'false') {
    return {
      level: 'L2',
      code: 'alter-column-tighten-not-null',
      message: `AlterColumn(${label}) 将列由可空收紧为非空（nullable: true -> false），会全表扫描校验且影响旧写入，归为 L2`,
      label,
    }
  }

  const newT = parsePostgresStringType(newTypeStr)
  const oldT = parsePostgresStringType(oldTypeStr)
  const sameExactType = newT.raw === oldT.raw
  const safeStringWiden =
    oldT.kind === 'varchar' &&
    (newT.kind === 'text' || (newT.kind === 'varchar' && newT.max >= oldT.max))

  if (!sameExactType && !safeStringWiden) {
    return {
      level: 'L2',
      code: 'alter-column-type-change',
      message: `AlterColumn(${label}) 变更列类型 (${oldTypeStr} -> ${newTypeStr})，归为 L2`,
      label,
    }
  }

  let maxLenSafe = true
  if ('maxLength' in namedArgs || 'oldMaxLength' in namedArgs) {
    if (newT.kind === 'text') {
      // varchar(N) -> text 时允许去掉 maxLength
      maxLenSafe = !('maxLength' in namedArgs) || namedArgs.maxLength === 'null'
    } else {
      const newMax = parseCSharpNonNegativeInt(namedArgs.maxLength)
      const oldMax = parseCSharpNonNegativeInt(namedArgs.oldMaxLength)
      if (newMax === null || oldMax === null || newMax < oldMax) {
        maxLenSafe = false
      }
    }
  }
  if (!maxLenSafe) {
    return {
      level: 'L2',
      code: 'alter-column-length-shrink',
      message: `AlterColumn(${label}) 疑似缩窄列长度或 maxLength 元数据不明确，按 fail-closed 归为 L2`,
      label,
    }
  }

  if (oldNullable === 'false' && newNullable === 'true' && sameExactType) {
    return {
      level: 'L1',
      code: 'alter-column-loosen-nullable',
      message: `AlterColumn(${label}) 仅放宽列为可空（nullable: false -> true，PostgreSQL 仅改系统目录零锁表）`,
      label,
    }
  }

  return {
    level: 'L1',
    code: 'alter-column-widen-string',
    message: `AlterColumn(${label}) 仅向后兼容地放宽长度/可空（${oldTypeStr} -> ${newTypeStr}，零重写零锁表）`,
    label,
  }
}

const ALLOWED_CREATE_TABLE_BUILDER_METHODS = new Set([
  'Column',
  'PrimaryKey',
  'ForeignKey',
  'UniqueConstraint',
  'CheckConstraint',
])

function inspectCreateTableBodySafety(argsRaw) {
  // Ensure no raw Sql or computed/default SQL expressions hide inside CreateTable columns
  // Note: defaultValueSql on a brand-new empty table does not rewrite existing rows,
  // but arbitrary builder methods outside Column/PrimaryKey/ForeignKey/UniqueConstraint/CheckConstraint fail closed.
  const calls = [...argsRaw.matchAll(/\btable\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:<|\()/g)]
  for (const m of calls) {
    if (!ALLOWED_CREATE_TABLE_BUILDER_METHODS.has(m[1])) {
      return {
        safe: false,
        code: 'unsupported-create-table-member',
        detail: `CreateTable 内包含未知的构建器调用 table.${m[1]}`,
      }
    }
  }
  return { safe: true }
}

/**
 * Classify a single newly-added C# EF Core migration source file.
 * @param {string} csharpSource
 * @param {{ filePath?: string, createdTables?: Set<string> }} [options]
 */
export function classifyMigrationSource(csharpSource, options = {}) {
  const filePath = options.filePath || '<memory>'
  const createdTables = options.createdTables || new Set()
  const findings = []
  const operationsSummary = []

  const extracted = extractMigrationUpMethod(csharpSource)
  if (!extracted.ok) {
    return {
      filePath,
      level: 'L2',
      operations: [],
      findings: [
        {
          level: 'L2',
          code: extracted.reason,
          message: `无法安全解析 Up(MigrationBuilder) 方法体（${extracted.reason}），按 fail-closed 归为 L2`,
        },
      ],
    }
  }

  const parsed = parseMigrationUpOperations(
    extracted.body,
    extracted.builderParam,
  )
  if (!parsed.ok) {
    return {
      filePath,
      level: 'L2',
      operations: [],
      findings: [
        {
          level: 'L2',
          code: parsed.reason,
          message: `Up 方法包含非标准 MigrationBuilder 调用语句（${parsed.reason}${parsed.snippet ? `: ${parsed.snippet}` : ''}），按 fail-closed 归为 L2`,
        },
      ],
    }
  }

  if (parsed.operations.length === 0) {
    return {
      filePath,
      level: 'L2',
      operations: [],
      findings: [
        {
          level: 'L2',
          code: 'empty-up-migration',
          message: '新增迁移文件的 Up 方法为空操作，需人工核实意图',
        },
      ],
    }
  }

  for (const op of parsed.operations) {
    const { method, args, namedArgs, argsRaw } = op

    if (method === 'CreateTable') {
      const tableKey = resolveTableKey(namedArgs, 'name', 'schema')
      if (!tableKey) {
        findings.push({
          level: 'L2',
          code: 'dynamic-table-name',
          message: 'CreateTable 表名或 schema 不是静态字符串字面量',
        })
        operationsSummary.push(`CreateTable(<dynamic>)`)
        continue
      }
      const bodyCheck = inspectCreateTableBodySafety(argsRaw)
      if (!bodyCheck.safe) {
        findings.push({
          level: 'L2',
          code: bodyCheck.code,
          message: bodyCheck.detail,
        })
        operationsSummary.push(`CreateTable(${tableKey})`)
        continue
      }
      createdTables.add(tableKey)
      operationsSummary.push(`CreateTable(${tableKey})`)
      findings.push({
        level: 'L1',
        code: 'create-table',
        message: `新建表 ${tableKey}`,
      })
      continue
    }

    if (method === 'CreateIndex') {
      const tableKey = resolveTableKey(namedArgs, 'table', 'schema')
      const idxName = parseCSharpStringLiteral(namedArgs.name) || '<unnamed>'
      operationsSummary.push(`CreateIndex(${tableKey || '<dynamic>'}#${idxName})`)
      if (!tableKey) {
        findings.push({
          level: 'L2',
          code: 'dynamic-index-target',
          message: `CreateIndex(${idxName}) 目标表名不是静态字符串字面量`,
        })
        continue
      }
      if (createdTables.has(tableKey)) {
        findings.push({
          level: 'L1',
          code: 'index-on-new-table',
          message: `在同批新建空表 ${tableKey} 上创建索引 ${idxName}`,
        })
      } else {
        findings.push({
          level: 'L2',
          code: 'index-on-existing-table',
          message: `在既有表 ${tableKey} 上执行非并发 CreateIndex(${idxName})，可能阻塞线上写事务（可改用 migrationBuilder.Sql(@"CREATE INDEX CONCURRENTLY IF NOT EXISTS ...", suppressTransaction: true) 降级为 L1）`,
        })
      }
      continue
    }

    if (method === 'AddColumn') {
      const tableKey = resolveTableKey(namedArgs, 'table', 'schema')
      const colName = parseCSharpStringLiteral(namedArgs.name)
      operationsSummary.push(
        `AddColumn(${tableKey || '<dynamic>'}.${colName || '<dynamic>'})`,
      )
      if (!tableKey || !colName) {
        findings.push({
          level: 'L2',
          code: 'dynamic-column-target',
          message: 'AddColumn 表名或列名不是静态字符串字面量',
        })
        continue
      }

      const hasSqlExpr =
        'defaultValueSql' in namedArgs || 'computedColumnSql' in namedArgs
      if (hasSqlExpr) {
        findings.push({
          level: 'L2',
          code: 'sql-expression-column',
          message: `AddColumn(${tableKey}.${colName}) 含 defaultValueSql / computedColumnSql，需人工确认锁表与重写影响`,
        })
        continue
      }

      if (createdTables.has(tableKey)) {
        findings.push({
          level: 'L1',
          code: 'column-on-new-table',
          message: `在同批新建表 ${tableKey} 上添加列 ${colName}`,
        })
        continue
      }

      if (namedArgs.nullable === 'true') {
        findings.push({
          level: 'L1',
          code: 'nullable-column-on-existing-table',
          message: `在既有表 ${tableKey} 上添加可空列 ${colName}（nullable: true，双跑向后兼容）`,
        })
      } else {
        findings.push({
          level: 'L2',
          code: 'non-nullable-column-on-existing-table',
          message: `在既有表 ${tableKey} 上添加非空列 ${colName}（nullable != true），需人工核对滚动发布兼容与默认值`,
        })
      }
      continue
    }

    if (
      method === 'AddPrimaryKey' ||
      method === 'AddUniqueConstraint' ||
      method === 'AddCheckConstraint'
    ) {
      const tableKey = resolveTableKey(namedArgs, 'table', 'schema')
      operationsSummary.push(`${method}(${tableKey || '<dynamic>'})`)
      if (tableKey && createdTables.has(tableKey)) {
        findings.push({
          level: 'L1',
          code: 'constraint-on-new-table',
          message: `在同批新建表 ${tableKey} 上执行 ${method}`,
        })
      } else {
        findings.push({
          level: 'L2',
          code: 'constraint-on-existing-table',
          message: `在既有表 ${tableKey || '<dynamic>'} 上执行 ${method}，可能锁表或破坏旧实例写入`,
        })
      }
      continue
    }

    if (method === 'AddForeignKey') {
      const tableKey = resolveTableKey(namedArgs, 'table', 'schema')
      const principalKey = resolveTableKey(
        namedArgs,
        'principalTable',
        'principalSchema',
      )
      operationsSummary.push(
        `AddForeignKey(${tableKey || '<dynamic>'}->${principalKey || '<dynamic>'})`,
      )
      if (
        tableKey &&
        principalKey &&
        createdTables.has(tableKey) &&
        createdTables.has(principalKey)
      ) {
        findings.push({
          level: 'L1',
          code: 'foreign-key-between-new-tables',
          message: `在同批新建表之间创建外键 ${tableKey} -> ${principalKey}`,
        })
      } else {
        findings.push({
          level: 'L2',
          code: 'foreign-key-touching-existing-table',
          message: `AddForeignKey(${tableKey || '<dynamic>'} -> ${principalKey || '<dynamic>'}) 涉及既有表，可能加锁影响写入`,
        })
      }
      continue
    }

    if (method === 'AlterColumn') {
      const verdict = classifyAlterColumnSafety(namedArgs, createdTables)
      operationsSummary.push(`AlterColumn(${verdict.label})`)
      findings.push({
        level: verdict.level,
        code: verdict.code,
        message: verdict.message,
      })
      continue
    }

    if (method === 'Sql') {
      const verdict = classifySqlSafety(args, namedArgs)
      operationsSummary.push(
        verdict.code === 'concurrent-index-on-existing-table'
          ? 'Sql(CREATE INDEX CONCURRENTLY)'
          : 'Sql',
      )
      findings.push({
        level: verdict.level,
        code: verdict.code,
        message: verdict.message,
      })
      continue
    }

    // Everything else (Drop*, AlterTable, Rename*, InsertData/UpdateData/DeleteData, etc.) is L2
    operationsSummary.push(method)
    findings.push({
      level: 'L2',
      code: `high-risk-op-${method}`,
      message: `包含需人工审批的迁移操作 migrationBuilder.${method}(...)`,
    })
  }

  const hasL2 = findings.some(f => f.level === 'L2')
  return {
    filePath,
    level: hasL2 ? 'L2' : 'L1',
    operations: operationsSummary,
    findings,
  }
}

/**
 * Classify a batch of migration diff entries.
 * @param {Array<{ status: string, path: string, content?: string }>} entries
 */
export function classifyMigrationDiffEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return {
      schemaVersion: 1,
      level: 'L0',
      autoDeployEligible: true,
      migrationFileCount: 0,
      summary: '无 EF Core 迁移变更（L0）',
      files: [],
      reasons: [],
    }
  }

  const normalized = entries
    .map(e => ({
      status: String(e.status || '').trim().toUpperCase(),
      path: String(e.path || '').replace(/\\/g, '/'),
      content: e.content,
    }))
    .sort((a, b) => a.path.localeCompare(b.path))

  const fileReports = []
  const reasons = []
  const addedMainPaths = new Set()
  const addedDesignerPaths = []

  // First pass: check snapshots, history mutations, and collect added main/designer files
  const mainMigrationsToInspect = []
  for (const item of normalized) {
    const baseName = posix.basename(item.path)
    if (!baseName.endsWith('.cs')) continue

    if (baseName.endsWith('ModelSnapshot.cs')) {
      if (item.status === 'D') {
        reasons.push({
          filePath: item.path,
          level: 'L2',
          code: 'snapshot-deleted',
          message: `删除了 DbContext ModelSnapshot（${item.path}）`,
        })
        fileReports.push({
          filePath: item.path,
          status: item.status,
          level: 'L2',
          operations: ['DeleteSnapshot'],
          findings: [reasons[reasons.length - 1]],
        })
      }
      continue
    }

    if (baseName.endsWith('.Designer.cs')) {
      if (item.status !== 'A') {
        const finding = {
          filePath: item.path,
          level: 'L2',
          code: 'history-designer-mutated',
          message: `修改或删除了已存在的迁移 Designer 元数据（${item.status} ${item.path}）`,
        }
        reasons.push(finding)
        fileReports.push({
          filePath: item.path,
          status: item.status,
          level: 'L2',
          operations: [`${item.status}:Designer`],
          findings: [finding],
        })
      } else {
        addedDesignerPaths.push(item.path)
      }
      continue
    }

    // Main migration .cs file
    if (item.status !== 'A') {
      const finding = {
        filePath: item.path,
        level: 'L2',
        code: 'history-migration-mutated',
        message: `非纯新增迁移文件（${item.status} ${item.path}），严禁无人值守自动放行`,
      }
      reasons.push(finding)
      fileReports.push({
        filePath: item.path,
        status: item.status,
        level: 'L2',
        operations: [`${item.status}:HistoryMigration`],
        findings: [finding],
      })
      continue
    }

    addedMainPaths.add(item.path)
    mainMigrationsToInspect.push(item)
  }

  for (const designerPath of addedDesignerPaths) {
    const expectedMain = designerPath.replace(/\.Designer\.cs$/, '.cs')
    if (!addedMainPaths.has(expectedMain)) {
      const finding = {
        filePath: designerPath,
        level: 'L2',
        code: 'orphan-designer-file',
        message: `新增了孤立的 Designer 文件 ${designerPath}，缺少配对主迁移文件`,
      }
      reasons.push(finding)
      fileReports.push({
        filePath: designerPath,
        status: 'A',
        level: 'L2',
        operations: ['OrphanDesigner'],
        findings: [finding],
      })
    }
  }

  if (mainMigrationsToInspect.length === 0 && fileReports.length === 0) {
    return {
      schemaVersion: 1,
      level: 'L0',
      autoDeployEligible: true,
      migrationFileCount: 0,
      summary: '无 EF Core 迁移变更（L0）',
      files: [],
      reasons: [],
    }
  }

  // Inspect added main migrations in chronological filename order
  mainMigrationsToInspect.sort((a, b) =>
    posix.basename(a.path).localeCompare(posix.basename(b.path)),
  )
  const createdTables = new Set()

  for (const item of mainMigrationsToInspect) {
    if (typeof item.content !== 'string') {
      const finding = {
        filePath: item.path,
        level: 'L2',
        code: 'missing-migration-content',
        message: `无法读取新增迁移文件内容（${item.path}），按 fail-closed 归为 L2`,
      }
      reasons.push(finding)
      fileReports.push({
        filePath: item.path,
        status: item.status,
        level: 'L2',
        operations: [],
        findings: [finding],
      })
      continue
    }

    const report = classifyMigrationSource(item.content, {
      filePath: item.path,
      createdTables,
    })
    fileReports.push({
      filePath: item.path,
      status: item.status,
      level: report.level,
      operations: report.operations,
      findings: report.findings,
    })
    for (const f of report.findings) {
      reasons.push({ filePath: item.path, ...f })
    }
  }

  const hasL2 = fileReports.some(f => f.level === 'L2')
  const level = hasL2 ? 'L2' : 'L1'
  const l2Count = fileReports.filter(f => f.level === 'L2').length
  const summary =
    level === 'L1'
      ? `纯加性兼容迁移（L1，共 ${fileReports.length} 个新增迁移文件，零锁表/零破坏性操作）`
      : `需人工审查迁移（L2，共 ${fileReports.length} 个变更项中 ${l2Count} 项命中锁表/非空/破坏性或原生 SQL 规则）`

  return {
    schemaVersion: 1,
    level,
    autoDeployEligible: level === 'L1',
    migrationFileCount: fileReports.length,
    summary,
    files: fileReports,
    reasons,
  }
}

/**
 * Format classification report as GitHub-Flavored Markdown for CI Step Summary.
 */
export function renderMigrationRiskMarkdown(report) {
  const badgeMap = {
    L0: '🟢 **L0（无迁移变更）**',
    L1: '🟡 **L1（纯加性低风险迁移 · 滚动兼容）**',
    L2: '🟠 **L2（需人工审查迁移 · 含锁表/非空/破坏性/原生 SQL）**',
  }
  const lines = [
    '### 🗄️ EF Core 数据库迁移静态风险分级',
    '',
    `- **风险等级**：${badgeMap[report.level] || report.level}`,
    `- **判定摘要**：${report.summary}`,
  ]

  if (report.files && report.files.length > 0) {
    lines.push(
      '',
      '| 迁移文件 | 等级 | 识别操作 | 关键判定依据 |',
      '| --- | :---: | --- | --- |',
    )
    for (const file of report.files) {
      const shownOps = file.operations.slice(0, 6).map(o => `\`${o}\``)
      if (file.operations.length > 6) {
        shownOps.push(`… 等共 ${file.operations.length} 项`)
      }
      const ops = shownOps.length > 0 ? shownOps.join(', ') : '-'
      const keyNotes = file.findings
        .filter(f => (file.level === 'L2' ? f.level === 'L2' : true))
        .slice(0, 3)
        .map(f => f.message.replace(/\|/g, '\\|'))
        .join('；')
      lines.push(
        `| \`${file.filePath}\` | **${file.level}** | ${ops} | ${keyNotes || '-'} |`,
      )
    }
  }

  if (report.level === 'L2') {
    lines.push(
      '',
      '> 💡 **Expand-and-Contract 零停机两步拆分指引（见 `docs/zero-downtime-blue-green-blueprint.md` 阶段 3）**：',
      '> L2 迁移无法走蓝绿零停机通道，须在低峰维护窗发布。若涉及删列、改列类型、重命名或给既有表加非空列，建议拆成两班：',
      '> 1. **第 1 班（L1 · 可蓝绿零停机）**：仅新增可空列或新表（既有表补索引可改用 `migrationBuilder.Sql(@"CREATE INDEX CONCURRENTLY IF NOT EXISTS ...", suppressTransaction: true)`），应用代码先兼容双写/兜底回退读取并完成历史数据回填；',
      '> 2. **第 2 班（低峰收缩）**：确认旧实例与旧读取逻辑彻底退场后，再执行 `DropColumn` / `AlterColumn` 等收缩迁移。',
    )
  }

  lines.push('')
  return lines.join('\n')
}

function runGit(repoRoot, args) {
  return execFileSync('git', ['-C', repoRoot, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/**
 * Classify migrations between two git commits in `repoRoot`.
 */
export function classifyGitRangeMigrations({ repoRoot, baseSha, headSha }) {
  const normBase = String(baseSha ?? '').trim()
  const normHead = String(headSha ?? '').trim()
  if (!SHA40_RE.test(normBase) || !SHA40_RE.test(normHead)) {
    throw new Error(`classifyGitRangeMigrations 要求 40 位提交 SHA（base=${normBase || '<空>'}, head=${normHead || '<空>'}）`)
  }
  const diffRaw = runGit(repoRoot, [
    'diff',
    '--name-status',
    '--no-renames',
    `${normBase}..${normHead}`,
    '--',
    'src/*/Migrations/*',
  ])

  const entries = []
  for (const line of diffRaw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const tabIdx = trimmed.indexOf('\t')
    if (tabIdx < 0) continue
    const status = trimmed.slice(0, tabIdx).trim().charAt(0).toUpperCase()
    const path = trimmed.slice(tabIdx + 1).trim().replace(/\\/g, '/')
    let content
    if (
      status === 'A' &&
      path.endsWith('.cs') &&
      !path.endsWith('.Designer.cs') &&
      !path.endsWith('ModelSnapshot.cs')
    ) {
      content = runGit(repoRoot, ['show', `${headSha}:${path}`])
    }
    entries.push({ status, path, content })
  }

  return classifyMigrationDiffEntries(entries)
}

function parseMigrationFileEntry(rawPath) {
  const normPath = String(rawPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
  if (
    !normPath.endsWith('.cs') ||
    normPath.endsWith('.Designer.cs') ||
    normPath.endsWith('ModelSnapshot.cs')
  ) {
    return null
  }
  const fileName = posix.basename(normPath)
  const match = fileName.match(MAIN_MIGRATION_FILE_RE)
  if (!match) return null
  const directory = posix.dirname(normPath)
  return {
    path: normPath,
    directory,
    context: REGISTERED_MIGRATION_CONTEXTS[directory] ?? 'Unknown',
    fileName,
    migrationId: fileName.slice(0, -3),
    timestamp: match[1],
  }
}

/**
 * 跨平台纯函数：检查 EF Core 迁移时间戳单调递增与同上下文单迁移约束。
 * 与 scripts/ci/check-ef-migration-history.sh (L283-338) 口径一致。
 */
export function evaluateMigrationHistoryMonotonicity({
  baseFiles = [],
  headFiles = [],
}) {
  const basePathSet = new Set()
  const baseMaxTimestampByDir = {}

  for (const raw of baseFiles) {
    const entry = parseMigrationFileEntry(raw)
    if (!entry) continue
    basePathSet.add(entry.path)
    const prev = baseMaxTimestampByDir[entry.directory]
    if (!prev || entry.timestamp > prev) {
      baseMaxTimestampByDir[entry.directory] = entry.timestamp
    }
  }

  const seenHeadPaths = new Set()
  const headEntries = []
  for (const raw of headFiles) {
    const entry = parseMigrationFileEntry(raw)
    if (!entry || seenHeadPaths.has(entry.path)) continue
    seenHeadPaths.add(entry.path)
    headEntries.push(entry)
  }
  headEntries.sort((a, b) => a.path.localeCompare(b.path))

  const newMigrations = headEntries.filter(entry => !basePathSet.has(entry.path))
  const violations = []
  const newByDir = new Map()
  const seenDirTimestamp = new Map()

  for (const entry of newMigrations) {
    const baseMax = baseMaxTimestampByDir[entry.directory]
    if (baseMax && entry.timestamp <= baseMax) {
      violations.push({
        code: 'timestamp_inversion',
        context: entry.context,
        directory: entry.directory,
        path: entry.path,
        timestamp: entry.timestamp,
        baseMaxTimestamp: baseMax,
        message: `${entry.context} 新增迁移 ${entry.fileName} 的时间戳 ${entry.timestamp} 不晚于基线最新值 ${baseMax}`,
      })
    }

    const tsKey = `${entry.directory}|${entry.timestamp}`
    if (seenDirTimestamp.has(tsKey)) {
      violations.push({
        code: 'duplicate_timestamp',
        context: entry.context,
        directory: entry.directory,
        path: entry.path,
        timestamp: entry.timestamp,
        duplicateWith: seenDirTimestamp.get(tsKey),
        message: `${entry.context} 存在重复迁移时间戳 ${entry.timestamp}: ${entry.fileName}`,
      })
    } else {
      seenDirTimestamp.set(tsKey, entry.path)
    }

    const list = newByDir.get(entry.directory) ?? []
    list.push(entry)
    newByDir.set(entry.directory, list)
  }

  for (const [directory, list] of newByDir.entries()) {
    if (list.length > 1) {
      const context = REGISTERED_MIGRATION_CONTEXTS[directory] ?? 'Unknown'
      violations.push({
        code: 'multiple_migrations_per_context',
        context,
        directory,
        count: list.length,
        paths: list.map(item => item.path),
        message: `同一 PR 的 ${context} 新增了 ${list.length} 个迁移（每条迁移线上限 1 个）`,
      })
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    baseMaxTimestampByDir,
    newMigrations,
  }
}

/**
 * 结合 git 树（可选合并工作区未提交文件）执行单调历史检查与 L0/L1/L2 分级。
 */
export function checkGitEfMigrationHistory({
  repoRoot,
  baseRef,
  headRef = 'HEAD',
  includeWorkingTree = false,
}) {
  const baseSha = runGit(repoRoot, [
    'rev-parse',
    '--verify',
    `${baseRef}^{commit}`,
  ]).trim()
  const headSha = runGit(repoRoot, [
    'rev-parse',
    '--verify',
    `${headRef}^{commit}`,
  ]).trim()

  const listMigrationFilesAt = sha =>
    runGit(repoRoot, ['ls-tree', '-r', '--name-only', sha, '--', MIGRATION_ROOT])
      .split(/\r?\n/)
      .map(s => s.trim().replace(/\\/g, '/'))
      .filter(Boolean)

  const baseFiles = listMigrationFilesAt(baseSha)
  const baseSet = new Set(baseFiles)
  const headFilesSet = new Set(listMigrationFilesAt(headSha))

  const diffRaw = runGit(repoRoot, [
    'diff',
    '--name-status',
    '--no-renames',
    `${baseSha}..${headSha}`,
    '--',
    'src/*/Migrations/*',
  ])
  const entryMap = new Map()
  for (const line of diffRaw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const tabIdx = trimmed.indexOf('\t')
    if (tabIdx < 0) continue
    const status = trimmed.slice(0, tabIdx).trim().charAt(0).toUpperCase()
    const path = trimmed.slice(tabIdx + 1).trim().replace(/\\/g, '/')
    let content
    if (
      status === 'A' &&
      path.endsWith('.cs') &&
      !path.endsWith('.Designer.cs') &&
      !path.endsWith('ModelSnapshot.cs')
    ) {
      content = runGit(repoRoot, ['show', `${headSha}:${path}`])
    }
    entryMap.set(path, { status, path, content })
  }

  if (includeWorkingTree) {
    const wtStatus = runGit(repoRoot, [
      'status',
      '--porcelain=v1',
      '-uall',
      '--',
      MIGRATION_ROOT,
    ])
    for (const line of wtStatus.split(/\r?\n/)) {
      if (!line || line.length < 4) continue
      const xy = line.slice(0, 2)
      let filePath = line.slice(3).trim()
      if (filePath.includes(' -> ')) {
        filePath = filePath.split(' -> ').pop().trim()
      }
      filePath = filePath.replace(/^"|"$/g, '').replace(/\\/g, '/')
      if (!filePath) continue

      if (xy.includes('D')) {
        headFilesSet.delete(filePath)
        if (baseSet.has(filePath)) {
          entryMap.set(filePath, { status: 'D', path: filePath })
        } else {
          entryMap.delete(filePath)
        }
        continue
      }

      headFilesSet.add(filePath)
      const isNewAgainstBase = !baseSet.has(filePath)
      const status = isNewAgainstBase ? 'A' : 'M'
      let content
      if (
        status === 'A' &&
        filePath.endsWith('.cs') &&
        !filePath.endsWith('.Designer.cs') &&
        !filePath.endsWith('ModelSnapshot.cs')
      ) {
        const absPath = join(repoRoot, filePath)
        if (existsSync(absPath)) {
          content = readFileSync(absPath, 'utf8')
        }
      }
      entryMap.set(filePath, { status, path: filePath, content })
    }
  }

  const headFiles = [...headFilesSet].sort()
  const monotonicity = evaluateMigrationHistoryMonotonicity({
    baseFiles,
    headFiles,
  })
  const riskReport = classifyMigrationDiffEntries([...entryMap.values()])

  return {
    schemaVersion: 1,
    ok: monotonicity.ok,
    level: riskReport.level,
    autoDeployEligible: riskReport.autoDeployEligible,
    summary: riskReport.summary,
    reasons: riskReport.reasons,
    violations: monotonicity.violations,
    baseMaxTimestampByDir: monotonicity.baseMaxTimestampByDir,
    newMigrations: monotonicity.newMigrations,
    baseSha,
    headSha,
  }
}

function renderHistoryCheckText(result) {
  const lines = [
    `EF Migration History Check: ok=${result.ok} level=${result.level} new=${result.newMigrations.length} violations=${result.violations.length}`,
  ]
  for (const m of result.newMigrations) {
    lines.push(`  + [${m.context}] ${m.path}`)
  }
  for (const v of result.violations) {
    lines.push(`  ! [${v.code}] ${v.message}`)
  }
  return `${lines.join('\n')}\n`
}

export function runCli(argv = process.argv.slice(2)) {
  let repoRoot = process.cwd()
  let base = ''
  let head = 'HEAD'
  let format = 'json'
  let summaryFile = ''
  let githubOutput = ''
  let fileInput = ''
  let checkHistory = false
  let enforceMonotonic = false
  let includeWorkingTree = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--repo-root' && argv[i + 1]) {
      repoRoot = resolve(argv[++i])
    } else if (arg === '--base' && argv[i + 1] !== undefined) {
      base = argv[++i].trim()
    } else if (arg === '--head' && argv[i + 1] !== undefined) {
      head = argv[++i].trim() || 'HEAD'
    } else if (arg === '--format' && argv[i + 1]) {
      format = argv[++i].trim()
    } else if (arg === '--summary-file' && argv[i + 1] !== undefined) {
      summaryFile = argv[++i].trim()
    } else if (arg === '--github-output' && argv[i + 1] !== undefined) {
      githubOutput = argv[++i].trim()
    } else if (arg === '--file' && argv[i + 1]) {
      fileInput = resolve(argv[++i])
    } else if (arg === '--check-history') {
      checkHistory = true
    } else if (arg === '--enforce-monotonic') {
      enforceMonotonic = true
    } else if (arg === '--include-working-tree') {
      includeWorkingTree = true
    }
  }

  if (checkHistory) {
    if (base.startsWith('-') || head.startsWith('-')) {
      throw new Error('拒绝以 "-" 开头的 --base 或 --head 参数')
    }
    let baseRef = base
    if (!baseRef || ZERO_SHA_RE.test(baseRef)) {
      baseRef = `${head}~1`
    }
    const result = checkGitEfMigrationHistory({
      repoRoot,
      baseRef,
      headRef: head,
      includeWorkingTree,
    })
    if (format === 'text') {
      process.stdout.write(renderHistoryCheckText(result))
    } else if (format === 'markdown') {
      process.stdout.write(
        `${renderMigrationRiskMarkdown(result)}${renderHistoryCheckText(result)}`,
      )
    } else {
      process.stdout.write(`${JSON.stringify(result)}\n`)
    }
    return enforceMonotonic && !result.ok ? 1 : 0
  }

  let report
  if (fileInput) {
    const content = readFileSync(fileInput, 'utf8')
    report = classifyMigrationDiffEntries([
      { status: 'A', path: fileInput, content },
    ])
  } else {
    if (base.startsWith('-') || head.startsWith('-')) {
      throw new Error('拒绝以 "-" 开头的 --base 或 --head 参数')
    }
    const resolvedHead = runGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${head}^{commit}`]).trim()
    let resolvedBase = ''
    if (!base || ZERO_SHA_RE.test(base)) {
      // Fallback to HEAD~1 when workflow_dispatch or initial push has empty/zero before SHA
      try {
        resolvedBase = runGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${resolvedHead}~1^{commit}`]).trim()
      } catch {
        report = classifyMigrationDiffEntries([])
      }
    } else {
      resolvedBase = runGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`]).trim()
    }
    if (!report) {
      report = classifyGitRangeMigrations({
        repoRoot,
        baseSha: resolvedBase,
        headSha: resolvedHead,
      })
    }
  }

  if (summaryFile) {
    appendFileSync(summaryFile, `${renderMigrationRiskMarkdown(report)}\n`, 'utf8')
  }
  if (githubOutput) {
    appendFileSync(
      githubOutput,
      `migration_risk=${report.level}\nmigration_auto_eligible=${report.autoDeployEligible}\n`,
      'utf8',
    )
  }

  if (format === 'markdown') {
    process.stdout.write(renderMigrationRiskMarkdown(report))
  } else {
    process.stdout.write(`${JSON.stringify(report)}\n`)
  }
  return 0
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isMain) {
  try {
    process.exitCode = runCli()
  } catch (err) {
    console.error(
      `[classify-ef-migrations] error: ${err instanceof Error ? err.message : String(err)}`,
    )
    process.exitCode = 1
  }
}
