import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  checkGitEfMigrationHistory,
  classifyMigrationDiffEntries,
  classifyMigrationSource,
  evaluateMigrationHistoryMonotonicity,
  renderMigrationRiskMarkdown,
  runCli,
} from './classify-ef-migrations.mjs'

test('无迁移变更时返回 L0 且允许自动发布', () => {
  const res = classifyMigrationDiffEntries([])
  assert.equal(res.level, 'L0')
  assert.equal(res.autoDeployEligible, true)
  assert.equal(res.migrationFileCount, 0)
})

test('等价样本：纯新建表及同表索引（不依赖仓库旧迁移文件存在性）判定为 L1', () => {
  const rel =
    'src/Acme.EntityFrameworkCore/Migrations/Hr/20261111033131_AddPartnerEmployeeMappings.cs'
  const content = `
    public partial class AddPartnerEmployeeMappings : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.CreateTable(
          name: "AppPartnerEmployeeMappings",
          columns: table => new {
            Id = table.Column<Guid>(type: "uuid", nullable: false),
            EmployeeId = table.Column<Guid>(type: "uuid", nullable: false),
            ExternalCode = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: false)
          },
          constraints: table => {
            table.PrimaryKey("PK_AppPartnerEmployeeMappings", x => x.Id);
          });
        migrationBuilder.CreateIndex(
          name: "IX_AppPartnerEmployeeMappings_EmployeeId",
          table: "AppPartnerEmployeeMappings",
          column: "EmployeeId",
          unique: true);
      }
    }
  `
  const res = classifyMigrationDiffEntries([
    { status: 'A', path: rel, content },
    {
      status: 'A',
      path: rel.replace(/\.cs$/, '.Designer.cs'),
    },
    {
      status: 'M',
      path: 'src/Acme.EntityFrameworkCore/Migrations/Hr/HrDbContextModelSnapshot.cs',
    },
  ])
  assert.equal(res.level, 'L1')
  assert.equal(res.autoDeployEligible, true)
  assert.equal(res.migrationFileCount, 1)
})

test('等价样本：既有表纯新增可空列判定为 L1', () => {
  const rel =
    'src/Acme.EntityFrameworkCore/Migrations/Query/20261105041522_Added_MoCloseRateScheduleFields.cs'
  const content = `
    public partial class Added_MoCloseRateScheduleFields : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.AddColumn<string>(name: "Field1", table: "AppMoCloseRates", type: "text", nullable: true);
        migrationBuilder.AddColumn<string>(name: "Field2", table: "AppMoCloseRates", type: "text", nullable: true);
        migrationBuilder.AddColumn<int>(name: "Field3", table: "AppMoCloseRates", type: "integer", nullable: true);
        migrationBuilder.AddColumn<DateTime>(name: "Field4", table: "AppMoCloseRates", type: "timestamp without time zone", nullable: true);
        migrationBuilder.AddColumn<decimal>(name: "Field5", table: "AppMoCloseRates", type: "numeric", nullable: true);
      }
    }
  `
  const res = classifyMigrationSource(content, { filePath: rel })
  assert.equal(res.level, 'L1')
  assert.equal(res.operations.length, 5)
})

test('等价样本：既有表新增非空列严格判定为 L2', () => {
  const rel =
    'src/Acme.EntityFrameworkCore/Migrations/Admin/20261102021206_ApprovalOperations.cs'
  const content = `
    public partial class ApprovalOperations : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.AddColumn<int>(
          name: "RetryCount",
          table: "AppApprovalTasks",
          type: "integer",
          nullable: false,
          defaultValue: 0);
      }
    }
  `
  const res = classifyMigrationSource(content, { filePath: rel })
  assert.equal(res.level, 'L2')
  assert.ok(
    res.findings.some(f => f.code === 'non-nullable-column-on-existing-table'),
  )
})

test('既有表非并发 CreateIndex、DropColumn、AlterColumn、原生 Sql 均严格归为 L2', () => {
  const cases = [
    {
      name: 'index-on-existing-table',
      src: `
        public partial class TestIdx : Migration {
          protected override void Up(MigrationBuilder migrationBuilder) {
            migrationBuilder.CreateIndex(
              name: "IX_Existing_Code",
              table: "AppExistingOrders",
              column: "Code");
          }
        }
      `,
      expectedCode: 'index-on-existing-table',
    },
    {
      name: 'drop-column',
      src: `
        public partial class TestDrop : Migration {
          protected override void Up(MigrationBuilder migrationBuilder) {
            migrationBuilder.DropColumn(name: "OldCol", table: "AppExistingOrders");
          }
        }
      `,
      expectedCode: 'high-risk-op-DropColumn',
    },
    {
      name: 'raw-sql-with-braces-and-quotes',
      src: `
        public partial class TestSql : Migration {
          protected override void Up(MigrationBuilder migrationBuilder) {
            // 注释里的 } 不得破坏解析
            migrationBuilder.Sql(@"UPDATE ""AppOrders"" SET ""Note"" = '{ok}(1);' WHERE 1=1;");
          }
        }
      `,
      expectedCode: 'high-risk-op-Sql',
    },
    {
      name: 'default-value-sql-on-existing-table',
      src: `
        public partial class TestDefaultSql : Migration {
          protected override void Up(MigrationBuilder migrationBuilder) {
            migrationBuilder.AddColumn<string>(
              name: "TraceToken",
              table: "AppExistingOrders",
              type: "text",
              nullable: true,
              defaultValueSql: "gen_random_uuid()::text");
          }
        }
      `,
      expectedCode: 'sql-expression-column',
    },
  ]

  for (const c of cases) {
    const res = classifyMigrationSource(c.src, { filePath: c.name })
    assert.equal(res.level, 'L2', `${c.name} 必须判定为 L2`)
    assert.ok(
      res.findings.some(f => f.code === c.expectedCode),
      `${c.name} 应包含原因码 ${c.expectedCode}，实际为 ${JSON.stringify(res.findings)}`,
    )
  }
})

test('篡改或删除历史迁移文件、孤立 Designer、Up 内任意 C# 控制流一律 fail-closed 判 L2', () => {
  const mutated = classifyMigrationDiffEntries([
    {
      status: 'M',
      path: 'src/Acme.EntityFrameworkCore/Migrations/20260101000000_Init.cs',
    },
  ])
  assert.equal(mutated.level, 'L2')
  assert.equal(mutated.autoDeployEligible, false)
  assert.ok(mutated.reasons.some(r => r.code === 'history-migration-mutated'))

  const orphan = classifyMigrationDiffEntries([
    {
      status: 'A',
      path: 'src/Acme.EntityFrameworkCore/Migrations/20260101000000_Orphan.Designer.cs',
    },
  ])
  assert.equal(orphan.level, 'L2')
  assert.ok(orphan.reasons.some(r => r.code === 'orphan-designer-file'))

  const arbitraryCode = classifyMigrationSource(`
    public partial class CustomIf : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        if (Environment.TickCount > 0) {
          migrationBuilder.AddColumn<string>(name: "A", table: "B", nullable: true);
        }
      }
    }
  `)
  assert.equal(arbitraryCode.level, 'L2')
  assert.ok(
    arbitraryCode.findings.some(f => f.code === 'non-migration-builder-statement'),
  )
})

test('同批次前一个迁移新建表、后一个迁移在该表上建索引仍正确归为 L1', () => {
  const first = `
    public partial class FirstCreate : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.CreateTable(
          name: "AppBatchItems",
          columns: table => new { Id = table.Column<Guid>(type: "uuid", nullable: false) },
          constraints: table => { table.PrimaryKey("PK_AppBatchItems", x => x.Id); });
      }
    }
  `
  const second = `
    public partial class SecondIndex : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.CreateIndex(
          name: "IX_AppBatchItems_Id",
          table: "AppBatchItems",
          column: "Id");
      }
    }
  `
  const report = classifyMigrationDiffEntries([
    {
      status: 'A',
      path: 'src/Acme.EntityFrameworkCore/Migrations/20261112010000_FirstCreate.cs',
      content: first,
    },
    {
      status: 'A',
      path: 'src/Acme.EntityFrameworkCore/Migrations/20261112020000_SecondIndex.cs',
      content: second,
    },
  ])
  assert.equal(report.level, 'L1')
  assert.equal(report.autoDeployEligible, true)

  const md = renderMigrationRiskMarkdown(report)
  assert.match(md, /L1（纯加性低风险迁移/)
  assert.match(md, /20261112010000_FirstCreate\.cs/)
  assert.match(md, /20261112020000_SecondIndex\.cs/)
  assert.doesNotMatch(md, /Expand-and-Contract/)
})

test('L2 迁移 Markdown 摘要自动附带 Expand-and-Contract 零停机两步拆分指引', () => {
  const dropSrc = `
    public partial class DropLegacyCol : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.DropColumn(name: "LegacyCode", table: "AppOrders");
      }
    }
  `
  const report = classifyMigrationDiffEntries([
    {
      status: 'A',
      path: 'src/Acme.EntityFrameworkCore/Migrations/20261120010000_DropLegacyCol.cs',
      content: dropSrc,
    },
  ])
  assert.equal(report.level, 'L2')
  const md = renderMigrationRiskMarkdown(report)
  assert.match(md, /Expand-and-Contract/)
  assert.match(md, /第 1 班（L1 · 可蓝绿零停机）/)
  assert.match(md, /第 2 班（低峰收缩）/)
})

test('精准治本：AlterColumn 仅放宽 nullable (false->true) 或扩大 varchar 长度 / varchar->text 判定为 L1', () => {
  const safeLoosen = `
    public partial class LoosenRemarkNullable : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.AlterColumn<string>(
          name: "Remark",
          table: "AppOrders",
          type: "character varying(200)",
          maxLength: 200,
          nullable: true,
          oldClrType: typeof(string),
          oldType: "character varying(200)",
          oldMaxLength: 200,
          oldNullable: false);
      }
    }
  `
  const res1 = classifyMigrationSource(safeLoosen)
  assert.equal(res1.level, 'L1')
  assert.equal(res1.findings[0].code, 'alter-column-loosen-nullable')

  const safeWidenVarchar = `
    public partial class WidenOrderNote : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.AlterColumn<string>(
          name: "Note",
          table: "AppOrders",
          type: "character varying(500)",
          maxLength: 500,
          nullable: true,
          oldClrType: typeof(string),
          oldType: "character varying(128)",
          oldMaxLength: 128,
          oldNullable: true);
      }
    }
  `
  const res2 = classifyMigrationSource(safeWidenVarchar)
  assert.equal(res2.level, 'L1')
  assert.equal(res2.findings[0].code, 'alter-column-widen-string')

  const safeWidenToText = `
    public partial class WidenNoteToText : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.AlterColumn<string>(
          name: "Note",
          table: "AppOrders",
          type: "text",
          nullable: false,
          oldClrType: typeof(string),
          oldType: "character varying(256)",
          oldMaxLength: 256,
          oldNullable: false);
      }
    }
  `
  const res3 = classifyMigrationSource(safeWidenToText)
  assert.equal(res3.level, 'L1')
  assert.equal(res3.findings[0].code, 'alter-column-widen-string')
})

test('精准护栏 fail-closed：AlterColumn 收紧非空、缩窄长度或改变基础类型仍严格归为 L2', () => {
  const tightenNotNull = classifyMigrationSource(`
    public partial class TightenCol : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.AlterColumn<string>(
          name: "Code",
          table: "AppOrders",
          type: "character varying(64)",
          maxLength: 64,
          nullable: false,
          oldClrType: typeof(string),
          oldType: "character varying(64)",
          oldMaxLength: 64,
          oldNullable: true);
      }
    }
  `)
  assert.equal(tightenNotNull.level, 'L2')
  assert.equal(tightenNotNull.findings[0].code, 'alter-column-tighten-not-null')

  const shrinkLen = classifyMigrationSource(`
    public partial class ShrinkCol : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.AlterColumn<string>(
          name: "Code",
          table: "AppOrders",
          type: "character varying(32)",
          maxLength: 32,
          nullable: true,
          oldClrType: typeof(string),
          oldType: "character varying(128)",
          oldMaxLength: 128,
          oldNullable: true);
      }
    }
  `)
  assert.equal(shrinkLen.level, 'L2')
  assert.equal(shrinkLen.findings[0].code, 'alter-column-type-change')

  const changeType = classifyMigrationSource(`
    public partial class ChangeIntToLong : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.AlterColumn<long>(
          name: "Qty",
          table: "AppOrders",
          type: "bigint",
          nullable: false,
          oldClrType: typeof(int),
          oldType: "integer",
          oldNullable: false);
      }
    }
  `)
  assert.equal(changeType.level, 'L2')
  assert.equal(changeType.findings[0].code, 'alter-column-type-change')
})

test('evaluateMigrationHistoryMonotonicity 校验时间戳单调递增与同上下文单迁移约束', () => {
  const salesBase =
    'src/Acme.EntityFrameworkCore/Migrations/Sales/20261127110413_Added_StagnantMaterials.cs'
  const okRes = evaluateMigrationHistoryMonotonicity({
    baseFiles: [salesBase],
    headFiles: [
      salesBase,
      'src/Acme.EntityFrameworkCore/Migrations/Sales/20261128010000_NextFeature.cs',
      'src/Acme.EntityFrameworkCore/Migrations/Sales/20261128010000_NextFeature.Designer.cs',
      'src/Acme.EntityFrameworkCore/Migrations/Sales/SalesDbContextModelSnapshot.cs',
    ],
  })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.violations.length, 0)
  assert.equal(okRes.newMigrations.length, 1)

  const inverted = evaluateMigrationHistoryMonotonicity({
    baseFiles: [salesBase],
    headFiles: [
      salesBase,
      'src/Acme.EntityFrameworkCore/Migrations/Sales/20261127081619_EarlierRefactor.cs',
    ],
  })
  assert.equal(inverted.ok, false)
  assert.equal(inverted.violations[0].code, 'timestamp_inversion')
  assert.equal(inverted.violations[0].baseMaxTimestamp, '20261127110413')

  const multi = evaluateMigrationHistoryMonotonicity({
    baseFiles: [salesBase],
    headFiles: [
      salesBase,
      'src/Acme.EntityFrameworkCore/Migrations/Sales/20261128010000_First.cs',
      'src/Acme.EntityFrameworkCore/Migrations/Sales/20261128020000_Second.cs',
    ],
  })
  assert.equal(multi.ok, false)
  assert.ok(
    multi.violations.some(v => v.code === 'multiple_migrations_per_context'),
  )

  const dupTs = evaluateMigrationHistoryMonotonicity({
    baseFiles: [salesBase],
    headFiles: [
      salesBase,
      'src/Acme.EntityFrameworkCore/Migrations/Sales/20261128010000_Alpha.cs',
      'src/Acme.EntityFrameworkCore/Migrations/Sales/20261128010000_Beta.cs',
    ],
  })
  assert.equal(dupTs.ok, false)
  assert.ok(dupTs.violations.some(v => v.code === 'duplicate_timestamp'))
})

test('checkGitEfMigrationHistory 与 CLI --check-history 在真实临时 Git 仓识别 L2 时间戳倒挂并阻断', () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'han-ef-hist-'))
  try {
    const salesDir = join(
      repoDir,
      'src/Acme.EntityFrameworkCore/Migrations/Sales',
    )
    mkdirSync(salesDir, { recursive: true })
    const git = (...args) =>
      execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' })

    git('init', '-b', 'master')
    git('config', 'user.email', 'test@acme.local')
    git('config', 'user.name', 'Test User')
    writeFileSync(
      join(salesDir, '20261127110413_MasterAdded.cs'),
      'public partial class MasterAdded {}',
      'utf8',
    )
    git('add', '.')
    git('commit', '-m', 'base master')

    writeFileSync(
      join(salesDir, '20261127081619_EarlierL2Drop.cs'),
      `public partial class EarlierL2Drop : Migration {
        protected override void Up(MigrationBuilder migrationBuilder) {
          migrationBuilder.DropTable(name: "AppLegacyMappings");
        }
      }`,
      'utf8',
    )
    writeFileSync(
      join(salesDir, '20261127081619_EarlierL2Drop.Designer.cs'),
      'partial class EarlierL2Drop {}',
      'utf8',
    )
    git('add', '.')
    git('commit', '-m', 'pr earlier l2')

    const res = checkGitEfMigrationHistory({
      repoRoot: repoDir,
      baseRef: 'HEAD~1',
      headRef: 'HEAD',
    })
    assert.equal(res.ok, false)
    assert.equal(res.level, 'L2')
    assert.equal(res.violations[0].code, 'timestamp_inversion')

    const exitCode = runCli([
      '--repo-root',
      repoDir,
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--check-history',
      '--enforce-monotonic',
      '--format',
      'text',
    ])
    assert.equal(exitCode, 1)
  } finally {
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('Wave 11B-1A：非唯一 CREATE INDEX CONCURRENTLY + suppressTransaction: true 判为 L1，缺失/唯一/多语句/SELECT 严格 L2', () => {
  const safeNamed = classifyMigrationSource(`
    public partial class AddOrdersStatusIdx : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.Sql(
          sql: @"
            -- non-blocking concurrent index
            CREATE INDEX CONCURRENTLY IF NOT EXISTS ""IX_Orders_Status""
            ON ""Orders"" USING btree (""Status"")
            INCLUDE (""TenantId"")
            WHERE ""IsDeleted"" = false;
          ",
          suppressTransaction: true);
      }
    }
  `)
  assert.equal(safeNamed.level, 'L1')
  assert.equal(safeNamed.findings[0].code, 'concurrent-index-on-existing-table')
  assert.deepEqual(safeNamed.operations, ['Sql(CREATE INDEX CONCURRENTLY)'])

  const safePositional = classifyMigrationSource(`
    public partial class AddOrdersCreatedAtIdx : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.Sql(
          "CREATE INDEX CONCURRENTLY \\"IX_Orders_CreatedAt\\" ON public.\\"Orders\\" (\\"CreatedAt\\")",
          true);
      }
    }
  `)
  assert.equal(safePositional.level, 'L1')
  assert.equal(safePositional.findings[0].code, 'concurrent-index-on-existing-table')

  const missingSuppress = classifyMigrationSource(`
    public partial class UnsafeNoSuppress : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.Sql("CREATE INDEX CONCURRENTLY IF NOT EXISTS \\"IX_A\\" ON \\"T\\" (\\"C\\")");
      }
    }
  `)
  assert.equal(missingSuppress.level, 'L2')
  assert.equal(missingSuppress.findings[0].code, 'concurrent-index-missing-suppress-transaction')

  const suppressFalse = classifyMigrationSource(`
    public partial class UnsafeFalseSuppress : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.Sql(
          sql: "CREATE INDEX CONCURRENTLY \\"IX_A\\" ON \\"T\\" (\\"C\\")",
          suppressTransaction: false);
      }
    }
  `)
  assert.equal(suppressFalse.level, 'L2')
  assert.equal(suppressFalse.findings[0].code, 'concurrent-index-missing-suppress-transaction')

  const uniqueConcurrent = classifyMigrationSource(`
    public partial class UnsafeUniqueIdx : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.Sql(
          @"CREATE UNIQUE INDEX CONCURRENTLY ""IX_A"" ON ""T"" (""C"")",
          suppressTransaction: true);
      }
    }
  `)
  assert.equal(uniqueConcurrent.level, 'L2')
  assert.equal(uniqueConcurrent.findings[0].code, 'concurrent-unique-index')

  const nonConcurrent = classifyMigrationSource(`
    public partial class UnsafePlainCreateIdx : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.Sql(
          @"CREATE INDEX ""IX_A"" ON ""T"" (""C"")",
          suppressTransaction: true);
      }
    }
  `)
  assert.equal(nonConcurrent.level, 'L2')
  assert.equal(nonConcurrent.findings[0].code, 'non-concurrent-sql-index')

  const multiStmt = classifyMigrationSource(`
    public partial class UnsafeMultiStmt : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.Sql(
          @"CREATE INDEX CONCURRENTLY ""IX_A"" ON ""T"" (""C""); DROP TABLE ""Legacy"";",
          suppressTransaction: true);
      }
    }
  `)
  assert.equal(multiStmt.level, 'L2')
  assert.equal(multiStmt.findings[0].code, 'multi-statement-sql')

  const withSelect = classifyMigrationSource(`
    public partial class UnsafeSelectWhere : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.Sql(
          @"CREATE INDEX CONCURRENTLY ""IX_A"" ON ""T"" (""C"") WHERE ""Id"" IN (SELECT ""Id"" FROM ""Other"")",
          suppressTransaction: true);
      }
    }
  `)
  assert.equal(withSelect.level, 'L2')
  assert.equal(withSelect.findings[0].code, 'unsafe-sql-token')

  const dynamicSql = classifyMigrationSource(`
    public partial class UnsafeDynamicSql : Migration {
      protected override void Up(MigrationBuilder migrationBuilder) {
        migrationBuilder.Sql($"CREATE INDEX CONCURRENTLY IX_A ON T (C)", suppressTransaction: true);
      }
    }
  `)
  assert.equal(dynamicSql.level, 'L2')
})
