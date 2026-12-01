#Requires -Version 7.0
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Invoke-WgProcess {
    param([string]$File, [string[]]$Arguments, [string]$Directory, [int]$TimeoutSeconds = 90, [switch]$AllowFailure)
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $File
    $info.WorkingDirectory = $Directory
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.Environment['GIT_OPTIONAL_LOCKS'] = '0'
    $info.Environment['GIT_TERMINAL_PROMPT'] = '0'
    $info.Environment['GH_PROMPT_DISABLED'] = '1'
    $info.Environment['LC_ALL'] = 'C'
    foreach ($argument in $Arguments) { $info.ArgumentList.Add($argument) }
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $info
    try {
        [void]$process.Start()
        $output = $process.StandardOutput.ReadToEndAsync()
        $errors = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
            $process.Kill($true)
            throw "$File 执行超时；本轮停止，不判定为安全。"
        }
        $result = [pscustomobject]@{ Code = $process.ExitCode; Output = $output.GetAwaiter().GetResult(); Error = $errors.GetAwaiter().GetResult() }
        if ($result.Code -ne 0 -and -not $AllowFailure) {
            # 不把外部工具 stderr 写入报告：错误可能含带凭据的 URL。
            throw "$File 执行失败（退出码 $($result.Code)）；未输出可能敏感的 stderr。"
        }
        return $result
    } finally { $process.Dispose() }
}

function Invoke-WgGit {
    param([string]$Repository, [string[]]$Arguments, [switch]$AllowFailure, [int]$TimeoutSeconds = 90)
    Invoke-WgProcess -File git -Arguments (@('--no-optional-locks') + $Arguments) -Directory $Repository -TimeoutSeconds $TimeoutSeconds -AllowFailure:$AllowFailure
}

function Get-WgFullPath([string]$Path) {
    if (-not [IO.Path]::IsPathFullyQualified($Path)) { throw '必须使用绝对路径。' }
    if ($Path -match '[\x00-\x1f]') { throw '路径含控制字符。' }
    [IO.Path]::GetFullPath($Path).TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)
}

function Test-WgChildPath([string]$Path, [string]$Parent) {
    $pathValue = Get-WgFullPath $Path
    $parentValue = (Get-WgFullPath $Parent) + [IO.Path]::DirectorySeparatorChar
    $pathValue.StartsWith($parentValue, [StringComparison]::OrdinalIgnoreCase)
}

function Assert-WgNoReparsePoint([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    while ($null -ne $item) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '路径经过符号链接或 junction，禁止自动处置。' }
        $item = if ($item -is [IO.FileInfo]) { $item.Directory } else { $item.Parent }
    }
}

function Assert-WgSafeDestination([string]$Path) {
    $probe = Get-WgFullPath $Path
    while (-not (Test-Path -LiteralPath $probe)) {
        $parent = Split-Path -Parent $probe
        if (-not $parent -or $parent -eq $probe) { throw '找不到可验证的路径祖先。' }
        $probe = $parent
    }
    Assert-WgNoReparsePoint $probe
}

function Write-WgJson([string]$Path, $Value) {
    Assert-WgSafeDestination $Path
    $directory = Split-Path -Parent $Path
    [void][IO.Directory]::CreateDirectory($directory)
    Assert-WgNoReparsePoint $directory
    $staging = Join-Path $directory ('.write-' + [guid]::NewGuid().ToString('N'))
    try {
        [IO.File]::WriteAllText($staging, ($Value | ConvertTo-Json -Depth 15), [Text.UTF8Encoding]::new($false))
        [IO.File]::Move($staging, $Path, $true)
    } finally { if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Force } }
}

function Open-WgLock($Config) {
    Assert-WgSafeDestination $Config.StateRoot
    [void][IO.Directory]::CreateDirectory($Config.StateRoot)
    Assert-WgNoReparsePoint $Config.StateRoot
    # 所有登记、释放、扫描和回收共用一个跨进程文件锁。
    try { [IO.File]::Open((Join-Path $Config.StateRoot 'governance.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
    catch { throw '另一治理操作正在运行，请稍后重试。' }
}

function Get-WgLeasePath($Config, [string]$Path) {
    $bytes = [Text.Encoding]::UTF8.GetBytes((Get-WgFullPath $Path).ToLowerInvariant())
    $key = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
    Join-Path $Config.StateRoot "leases/$key.json"
}

function Get-WgLease($Config, [string]$Path) {
    $file = Get-WgLeasePath $Config $Path
    Assert-WgSafeDestination $file
    if (Test-Path -LiteralPath $file) { return Get-Content -LiteralPath $file -Raw | ConvertFrom-Json }
    return $null
}

function Get-WgTrees($Config) {
    $raw = (Invoke-WgGit $Config.Repository @('worktree', 'list', '--porcelain', '-z')).Output
    $trees = [Collections.Generic.List[object]]::new()
    foreach ($part in $raw.Split([char]0)) {
        if ($part.StartsWith('worktree ')) {
            $trees.Add([pscustomobject]@{ Path = Get-WgFullPath $part.Substring(9); Head = ''; Branch = ''; Locked = $false; Prunable = $false })
        } elseif ($part.StartsWith('HEAD ')) { $trees[-1].Head = $part.Substring(5) }
        elseif ($part.StartsWith('branch refs/heads/')) { $trees[-1].Branch = $part.Substring(18) }
        elseif ($part.StartsWith('locked')) { $trees[-1].Locked = $true }
        elseif ($part.StartsWith('prunable')) { $trees[-1].Prunable = $true }
    }
    return $trees.ToArray()
}

function Get-WgStatus([string]$Path) {
    # 非零退出必抛错，绝不能把空 stdout 当作 clean。生成物和 harness 改动也不豁免。
    (Invoke-WgGit $Path @('status', '--porcelain=v1', '-z', '--untracked-files=normal')).Output
}

$script:WgIgnoredCacheDirPattern = '^(web-react/(node_modules|\.next|out|build|coverage|playwright-report|test-results|blob-report)/|weapp-taro/(node_modules|dist|\.swc|\.temp|\.rn_temp)/|(src|test)/[^/]+/(bin|obj|Logs|TestResults|node_modules)/|src/[^/]+/wwwroot/libs/(.+/)?|(.+/)?(__pycache__|\.pytest_cache)/)$'
$script:WgIgnoredCacheFilePattern = '^(web-react/(next-env\.d\.ts|[^/]+\.tsbuildinfo)|(src|test)/[^/]+/Logs/.+|src/[^/]+/wwwroot/libs/.+|(.+/)?__pycache__/.+\.py[cod]|docker/monitoring/prometheus/targets/ci-node\.json|docs/api/openapi\.html)$'
$script:WgWarmupConfigRelPaths = @(
    'web-react/.env.local',
    'src/AcmePlatform.HttpApi.Host/appsettings.Development.json',
    'src/AcmePlatform.DbMigrator/appsettings.Development.json'
)

function Get-WgWarmupAllowedRelPaths([string]$WorktreePath) {
    $allowed = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($rel in $script:WgWarmupConfigRelPaths) { [void]$allowed.Add($rel) }
    $includeFile = Join-Path $WorktreePath '.worktreeinclude'
    if (Test-Path -LiteralPath $includeFile -PathType Leaf) {
        foreach ($ln in Get-Content -LiteralPath $includeFile -Encoding utf8 -ErrorAction SilentlyContinue) {
            $t = $ln.Trim()
            if (-not $t -or $t.StartsWith('#')) { continue }
            if ($t -match '\.\.|[\*\?]|^[\\/]|^[A-Za-z]:') { continue }
            [void]$allowed.Add(($t -replace '\\', '/'))
        }
    }
    return $allowed
}

function Test-WgWarmupUnmodifiedCopy($Config, [string]$WorktreePath, [string]$RelativePath) {
    if ($null -eq $Config -or -not $Config.Repository -or -not $RelativePath) { return $false }
    $wtFull = Get-WgFullPath $WorktreePath
    $repoFull = Get-WgFullPath $Config.Repository
    if ($wtFull -ieq $repoFull) { return $false }
    $norm = ($RelativePath -replace '\\', '/').TrimStart('/')
    $allowed = Get-WgWarmupAllowedRelPaths $wtFull
    if (-not $allowed.Contains($norm)) { return $false }
    $dst = Get-WgFullPath (Join-Path $wtFull $norm)
    $src = Get-WgFullPath (Join-Path $repoFull $norm)
    if (-not (Test-WgChildPath $dst $wtFull) -or -not (Test-WgChildPath $src $repoFull)) { return $false }
    if (-not (Test-Path -LiteralPath $dst -PathType Leaf) -or -not (Test-Path -LiteralPath $src -PathType Leaf)) { return $false }
    try {
        Assert-WgNoReparsePoint $dst
        Assert-WgNoReparsePoint $src
        $dstHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([IO.File]::ReadAllBytes($dst)))
        $srcHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([IO.File]::ReadAllBytes($src)))
        return ($dstHash -ceq $srcHash)
    } catch { return $false }
}

function Get-WgUnknownIgnored([string]$Path, $Config = $null) {
    $raw = (Invoke-WgGit $Path @('ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z')).Output
    @($raw.Split([char]0) | Where-Object {
        $_ -and $_ -notmatch $script:WgIgnoredCacheDirPattern -and
        $_ -notmatch $script:WgIgnoredCacheFilePattern -and
        -not (Test-WgWarmupUnmodifiedCopy $Config $Path $_)
    })
}

function Get-WgConfigString($Config, [string]$Name) {
    if ($null -eq $Config -or -not $Config.PSObject.Properties[$Name]) { return '' }
    $val = $Config.$Name
    if ($null -eq $val) { return '' }
    return ([string]$val).Trim()
}

function Test-WgGiteaConfigured($Config) {
    return ([bool](Get-WgConfigString $Config 'GiteaBaseUrl') -and [bool](Get-WgConfigString $Config 'GiteaRepository'))
}

function Test-WgPrSourceConfigured($Config) {
    return ((Test-WgGiteaConfigured $Config) -or [bool](Get-WgConfigString $Config 'GitHubRepository'))
}

function Test-WgAutoReleaseMergedPrEnabled($Config) {
    if ($null -eq $Config -or -not $Config.PSObject.Properties['AutoReleaseMergedPr']) { return $true }
    return [bool]$Config.AutoReleaseMergedPr
}

function Get-WgGiteaBaseUrl($Config) {
    $raw = (Get-WgConfigString $Config 'GiteaBaseUrl').TrimEnd('/')
    if (-not $raw) { throw '缺少 GiteaBaseUrl 配置。' }
    $uri = $null
    if (-not [Uri]::TryCreate($raw, [UriKind]::Absolute, [ref]$uri)) { throw 'GiteaBaseUrl 格式无效。' }
    if ($uri.UserInfo) { throw '安全红线：GiteaBaseUrl 禁止内嵌用户名或令牌。' }
    if ($uri.AbsolutePath -cne '/' -or $uri.Query -or $uri.Fragment) { throw '安全红线：GiteaBaseUrl 仅允许主机根地址（禁止含子路径、查询串或片段）。' }
    $allowLoopback = ($Config.PSObject.Properties['AllowInsecureLoopbackGiteaForTests'] -and [bool]$Config.AllowInsecureLoopbackGiteaForTests)
    if ($uri.Scheme -ceq 'https') {
        return "$($uri.Scheme)://$($uri.Authority)"
    }
    if ($allowLoopback -and $uri.Scheme -ceq 'http' -and ($uri.Host -ieq '127.0.0.1' -or $uri.Host -ieq 'localhost')) {
        return "$($uri.Scheme)://$($uri.Authority)"
    }
    throw '安全红线：GiteaBaseUrl 必须使用受信 HTTPS 协议。'
}

function Get-WgGiteaRepoSlug($Config) {
    $raw = (Get-WgConfigString $Config 'GiteaRepository') -replace '\.git$', ''
    if ($raw -notmatch '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$') { throw 'GiteaRepository 格式无效（需为 OWNER/REPO）。' }
    return $raw
}

function Get-WgGiteaToken($Config) {
    $tokenFile = Get-WgConfigString $Config 'GiteaTokenFile'
    if (-not $tokenFile) { $tokenFile = [string]$env:GITEA_TOKEN_FILE }
    if (-not $tokenFile -and $IsWindows) { $tokenFile = [string][Environment]::GetEnvironmentVariable('GITEA_TOKEN_FILE', 'User') }
    $tokenFile = $tokenFile.Trim()
    if ($tokenFile) {
        $fullTokenFile = Get-WgFullPath $tokenFile
        if (-not (Test-Path -LiteralPath $fullTokenFile -PathType Leaf)) { throw 'Gitea 令牌文件不存在。' }
        Assert-WgNoReparsePoint $fullTokenFile
        $content = [IO.File]::ReadAllText($fullTokenFile, [Text.Encoding]::UTF8).Trim()
        if (-not $content) { throw 'Gitea 令牌文件内容为空。' }
        return $content
    }
    $inline = [string]$env:GITEA_TOKEN
    if (-not $inline -and $IsWindows) { $inline = [string][Environment]::GetEnvironmentVariable('GITEA_TOKEN', 'User') }
    $inline = $inline.Trim()
    if ($inline) { return $inline }
    throw '缺少 Gitea 访问令牌（请配置 GITEA_TOKEN_FILE 或 GiteaTokenFile）。'
}

function Invoke-WgGiteaApiPage($Config, [string]$RelativePath, [int]$TimeoutSeconds = 20) {
    $baseUrl = Get-WgGiteaBaseUrl $Config
    $token = Get-WgGiteaToken $Config
    $handler = [System.Net.Http.SocketsHttpHandler]::new()
    # 禁止自动跟随重定向（防止登录页或 HTTP 降级），并保持 .NET 默认严格 TLS 证书校验。
    $handler.AllowAutoRedirect = $false
    $client = [System.Net.Http.HttpClient]::new($handler, $true)
    try {
        $client.Timeout = [TimeSpan]::FromSeconds($TimeoutSeconds)
        $request = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Get, ($baseUrl + $RelativePath))
        $request.Headers.Authorization = [System.Net.Http.Headers.AuthenticationHeaderValue]::new('token', $token)
        $request.Headers.Accept.Add([System.Net.Http.Headers.MediaTypeWithQualityHeaderValue]::new('application/json'))
        [void]$request.Headers.TryAddWithoutValidation('User-Agent', 'han-worktree-governance/1.0')
        try {
            $response = $client.SendAsync($request).GetAwaiter().GetResult()
            try {
                if (-not $response.IsSuccessStatusCode) {
                    throw "Gitea API 请求失败（HTTP $([int]$response.StatusCode)）。"
                }
                $totalCount = $null
                $totalValues = $null
                if ($response.Headers.TryGetValues('X-Total-Count', [ref]$totalValues)) {
                    $rawTotal = (@($totalValues) | Select-Object -First 1)
                    $parsedTotal = 0
                    if (-not [int]::TryParse([string]$rawTotal, [ref]$parsedTotal) -or $parsedTotal -lt 0) {
                        throw 'Gitea API 响应分页头 X-Total-Count 无效；已中止判断。'
                    }
                    $totalCount = $parsedTotal
                }
                $body = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
                if ([string]::IsNullOrWhiteSpace($body)) {
                    throw 'Gitea API 返回空响应体；已中止判断。'
                }
                $parsed = $body | ConvertFrom-Json -Depth 16 -NoEnumerate
                if ($null -eq $parsed -or $parsed -isnot [object[]]) {
                    throw 'Gitea API 响应非 JSON 数组；已中止判断。'
                }
                return [pscustomobject]@{
                    Items      = $parsed
                    TotalCount = $totalCount
                }
            } finally { $response.Dispose() }
        } finally { $request.Dispose() }
    } catch {
        # 绝不将异常内可能携带的令牌、URL 或响应体透出到报告。
        if ($_.Exception.Message -match '^Gitea API (请求失败（HTTP \d+）|响应分页头|返回空响应体|响应非 JSON 数组)') { throw }
        throw 'Gitea API 请求失败或超时；已中止判断。'
    } finally { $client.Dispose() }
}

function Convert-WgGiteaPullRequestRow($Pr, [string]$RepoOwner = '') {
    if ($null -eq $Pr) { return $null }
    if (-not $Pr.PSObject.Properties['number'] -or $null -eq $Pr.number) { return $null }
    $prNum = 0
    if (-not [int]::TryParse([string]$Pr.number, [ref]$prNum) -or $prNum -le 0) { return $null }
    $headObj = if ($Pr.PSObject.Properties['head']) { $Pr.head } else { $null }
    $baseObj = if ($Pr.PSObject.Properties['base']) { $Pr.base } else { $null }
    $headRef = if ($headObj -and $headObj.PSObject.Properties['ref'] -and $null -ne $headObj.ref) { [string]$headObj.ref } else { '' }
    $headLabel = if ($headObj -and $headObj.PSObject.Properties['label'] -and $null -ne $headObj.label) { ([string]$headObj.label).Trim() } else { '' }
    if ($headRef -like 'refs/pull/*' -and $headLabel) {
        # Gitea 合并 PR 并自动删除源分支后，API 会将 head.ref 改写为 refs/pull/<n>/head，原始同仓分支名保留在 head.label 中；跨 fork（异属主 owner:branch）拒绝冒充同仓分支。
        if (-not $headLabel.Contains(':')) {
            $headRef = $headLabel
        } elseif ($RepoOwner) {
            $colon = $headLabel.IndexOf(':')
            $labelOwner = $headLabel.Substring(0, $colon)
            $labelBranch = $headLabel.Substring($colon + 1)
            if ($labelOwner -ieq $RepoOwner -and $labelBranch) {
                $headRef = $labelBranch
            }
        }
    }
    $headSha = if ($headObj -and $headObj.PSObject.Properties['sha'] -and $null -ne $headObj.sha) { [string]$headObj.sha } else { '' }
    $baseRef = if ($baseObj -and $baseObj.PSObject.Properties['ref'] -and $null -ne $baseObj.ref) { [string]$baseObj.ref } else { '' }
    $merged = ($Pr.PSObject.Properties['merged'] -and [bool]$Pr.merged)
    $mergeSha = if ($Pr.PSObject.Properties['merge_commit_sha'] -and $null -ne $Pr.merge_commit_sha) { [string]$Pr.merge_commit_sha } else { '' }
    $mergedAt = if ($Pr.PSObject.Properties['merged_at'] -and $null -ne $Pr.merged_at) {
        $rawMergedAt = $Pr.merged_at
        if ($rawMergedAt -is [DateTimeOffset]) {
            $rawMergedAt.ToString('o', [Globalization.CultureInfo]::InvariantCulture)
        } elseif ($rawMergedAt -is [DateTime]) {
            if ($rawMergedAt.Kind -eq [DateTimeKind]::Unspecified) {
                [DateTime]::SpecifyKind($rawMergedAt, [DateTimeKind]::Utc).ToString('o', [Globalization.CultureInfo]::InvariantCulture)
            } else {
                $rawMergedAt.ToUniversalTime().ToString('o', [Globalization.CultureInfo]::InvariantCulture)
            }
        } else {
            [string]$rawMergedAt
        }
    } else { '' }
    if (-not $headRef -or -not $headSha -or -not $baseRef) { return $null }
    [pscustomobject]@{
        number      = $prNum
        headRefName = $headRef
        headRefOid  = $headSha
        baseRefName = $baseRef
        merged      = $merged
        mergeCommit = if ($mergeSha) { [pscustomobject]@{ oid = $mergeSha } } else { $null }
        mergedAt    = $mergedAt
    }
}

function Get-WgGiteaOpenPullRequests($Config) {
    $slug = Get-WgGiteaRepoSlug $Config
    $repoOwner = ($slug -split '/')[0]
    $items = [Collections.Generic.List[object]]::new()
    $limit = 50
    $maxPages = 20
    $expectedTotal = $null
    for ($page = 1; $page -le $maxPages; $page++) {
        $resp = Invoke-WgGiteaApiPage $Config "/api/v1/repos/$slug/pulls?state=open&limit=$limit&page=$page"
        $rows = @($resp.Items)
        if ($null -ne $resp.TotalCount) { $expectedTotal = [int]$resp.TotalCount }
        foreach ($row in $rows) {
            $converted = Convert-WgGiteaPullRequestRow $row $repoOwner
            if (-not $converted) { throw '开放 PR 元数据不完整，停止判断。' }
            $items.Add($converted)
        }
        if ($null -ne $expectedTotal) {
            if ($items.Count -ge $expectedTotal) { break }
            if ($rows.Count -eq 0 -or $page -eq $maxPages) { throw '开放 PR 结果可能截断，不能判定治理达标。' }
        } else {
            if ($rows.Count -lt $limit) { break }
            if ($page -eq $maxPages) { throw '开放 PR 结果可能截断，不能判定治理达标。' }
        }
    }
    if ($items.Count -ge 1000) { throw '开放 PR 结果可能截断，不能判定治理达标。' }
    return $items.ToArray()
}

function Get-WgGiteaClosedPullRequestBatch($Config, [int]$StartPage = 1, [int]$EndPage = 6, [string]$Branch = '') {
    $slug = Get-WgGiteaRepoSlug $Config
    $repoOwner = ($slug -split '/')[0]
    $items = [Collections.Generic.List[object]]::new()
    $limit = 50
    $exhausted = $false
    $seenRaw = 0
    $expectedTotal = $null
    $lastPage = $StartPage - 1
    for ($page = $StartPage; $page -le $EndPage; $page++) {
        $resp = Invoke-WgGiteaApiPage $Config "/api/v1/repos/$slug/pulls?state=closed&sort=recentupdate&limit=$limit&page=$page"
        $rows = @($resp.Items)
        $lastPage = $page
        $seenRaw += $rows.Count
        if ($null -ne $resp.TotalCount) { $expectedTotal = [int]$resp.TotalCount }
        foreach ($row in $rows) {
            $converted = Convert-WgGiteaPullRequestRow $row $repoOwner
            if (-not $converted -or -not $converted.merged -or -not $converted.mergeCommit -or -not $converted.mergeCommit.oid) { continue }
            if ($converted.baseRefName -cne $Config.BaseBranch) { continue }
            if ($Branch -and $converted.headRefName -cne $Branch) { continue }
            $items.Add($converted)
        }
        if ($rows.Count -eq 0) {
            $exhausted = $true
            break
        }
        if ($StartPage -eq 1 -and $null -ne $expectedTotal) {
            if ($seenRaw -ge $expectedTotal) {
                $exhausted = $true
                break
            }
        } elseif ($null -eq $expectedTotal -and $rows.Count -lt $limit) {
            $exhausted = $true
            break
        }
    }
    return [pscustomobject]@{
        PullRequests = $items.ToArray()
        Exhausted    = $exhausted
        NextPage     = $lastPage + 1
    }
}

function Get-WgGiteaMergedPullRequests($Config, [string]$Branch = '') {
    $endPage = if ($Branch) { 20 } else { 6 }
    $batch = Get-WgGiteaClosedPullRequestBatch $Config -StartPage 1 -EndPage $endPage -Branch $Branch
    return @($batch.PullRequests)
}

function Get-WgBase($Config, [switch]$Refresh) {
    if ($Refresh) {
        # 使用专用缓存 ref，不移动 master/origin/master，也不写共享 FETCH_HEAD。
        [void](Invoke-WgGit $Config.Repository @('fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', 'origin', "refs/heads/$($Config.BaseBranch):refs/worktree-governance/base"))
    }
    $raw = (Invoke-WgGit $Config.Repository @('ls-remote', '--heads', 'origin', "refs/heads/$($Config.BaseBranch)")).Output.Trim()
    $lines = @($raw -split '\r?\n' | Where-Object { $_ })
    if ($lines.Count -ne 1 -or $lines[0] -notmatch '^([0-9a-f]{40,64})\s+') { throw '远端基线读取不完整，停止判断。' }
    $sha = $Matches[1]
    [void](Invoke-WgGit $Config.Repository @('cat-file', '-e', "${sha}^{commit}"))
    return $sha
}

function Get-WgMergedPullRequests($Config, [string]$Branch) {
    if (Test-WgGiteaConfigured $Config) {
        return @(Get-WgGiteaMergedPullRequests $Config $Branch)
    }
    $ghRepo = Get-WgConfigString $Config 'GitHubRepository'
    if (-not $ghRepo) { return @() }
    $arguments = @('pr', 'list', '--repo', $ghRepo, '--state', 'merged', '--base', $Config.BaseBranch, '--limit', '300', '--json', 'number,headRefName,headRefOid,mergeCommit,mergedAt')
    if ($Branch) { $arguments += @('--head', $Branch) }
    $result = Invoke-WgProcess -File gh -Arguments $arguments -Directory $Config.Repository
    @($result.Output | ConvertFrom-Json)
}

function Get-WgPullRequestEvidence($Config, [string]$Head, [string]$BaseSha, [object[]]$PullRequests) {
    foreach ($pr in $PullRequests) {
        if ($null -eq $pr -or -not $pr.PSObject.Properties['number'] -or $null -eq $pr.number) { continue }
        if (-not $pr.PSObject.Properties['headRefOid'] -or [string]$pr.headRefOid -cne $Head) { continue }
        if (-not $pr.PSObject.Properties['mergeCommit'] -or $null -eq $pr.mergeCommit -or -not $pr.mergeCommit.PSObject.Properties['oid'] -or -not $pr.mergeCommit.oid) { continue }
        $merged = Invoke-WgGit $Config.Repository @('merge-base', '--is-ancestor', [string]$pr.mergeCommit.oid, $BaseSha) -AllowFailure
        if ($merged.Code -eq 0) { return "pr#$($pr.number):$Head" }
        if ($merged.Code -ne 1) { throw 'PR 合并目标查询失败。' }
    }
    return ''
}

function Get-WgMergeEvidence($Config, [string]$Head, [string]$BaseSha, [object[]]$PullRequests, [string]$Branch, [switch]$MergedSnapshotExhausted) {
    $ancestor = Invoke-WgGit $Config.Repository @('merge-base', '--is-ancestor', $Head, $BaseSha) -AllowFailure
    if ($ancestor.Code -eq 0) { return 'ancestor' }
    if ($ancestor.Code -ne 1) { throw '祖先关系查询失败。' }
    $evidence = Get-WgPullRequestEvidence $Config $Head $BaseSha $PullRequests
    if (-not $evidence -and -not $MergedSnapshotExhausted -and $Branch -and (Test-WgPrSourceConfigured $Config)) {
        # 快照只含最近一批已合并 PR；结案较久的任务在快照未见底时按分支名定向补查，判据仍是 head SHA 精确相同且合并提交在基线内。
        $evidence = Get-WgPullRequestEvidence $Config $Head $BaseSha @(Get-WgMergedPullRequests $Config $Branch)
    }
    # 分支名只用于缩小查询范围；不使用分支名、git cherry 或 CLOSED 作为删除授权。
    return $evidence
}

function Get-WgOccupants([string]$Path) {
    if (-not $IsWindows) { throw '尚未实现当前系统的占用检查，禁止自动回收。' }
    $root = (Get-WgFullPath $Path).Replace('/', '\')
    @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
        $_.Name -match '^(node|dotnet|esbuild|Code|Cursor|Codex)(\.exe)?$' -and $_.CommandLine -and
        ($_.CommandLine.Replace('/', '\').IndexOf($root, [StringComparison]::OrdinalIgnoreCase) -ge 0)
    } | ForEach-Object { $_.ProcessId })
}

# 仅缓存字面分支名的纯语法验证结果，不缓存授权字节、正文、hash或现场状态。
$script:WgValidatedLiteralBranches = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
function Assert-WgLiteralBranch($Config, [string]$Branch) {
    # --branch会展开@{-1}，授权必须是字面分支名，禁止依赖检出历史。
    if (-not $Branch -or $Branch.Contains('@{')) { throw '授权需要字面分支名。' }
    if (-not $script:WgValidatedLiteralBranches.Contains($Branch)) {
        [void](Invoke-WgGit $Config.Repository @('check-ref-format','--branch',$Branch))
        [void]$script:WgValidatedLiteralBranches.Add($Branch)
    }
}

function Get-WgLegacyAuthorization($Config) {
    if (-not $Config.PSObject.Properties['LegacyAuthorizationPath'] -or -not $Config.LegacyAuthorizationPath) { return $null }
    try {
        Assert-WgNoReparsePoint $Config.LegacyAuthorizationPath
        # 哈希与JSON必须来自同一份字节，避免验证后替换文件的双读窗口。
        $bytes = [IO.File]::ReadAllBytes($Config.LegacyAuthorizationPath)
        $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes))
        if ($hash -cne $Config.LegacyAuthorizationSha256) { throw 'hash' }
        $grant = [Text.Encoding]::UTF8.GetString($bytes).TrimStart([char]0xfeff) | ConvertFrom-Json
        if ($grant.SchemaVersion -ne 1 -or $grant.Approved -isnot [bool] -or -not $grant.Approved -or $grant.DeletionPerformed -isnot [bool] -or $grant.DeletionPerformed) { throw 'schema' }
        if ([DateTimeOffset]::Parse($grant.ObserveUntil) -lt [DateTimeOffset]::Parse($Config.ObserveUntil)) { throw 'observation' }
        $rows = @($grant.LegacyMergedWorktrees.Scope)
        if (-not $rows.Count) { throw 'empty' }
        $paths = @{}; $branches = @{}
        foreach ($row in $rows) {
            $full = Get-WgFullPath $row.Path
            if ($full -ine $row.Path -or $row.ExpectedHead -cnotmatch '^[0-9a-f]{40}$' -or -not $row.Branch -or $row.Branch -ceq $Config.BaseBranch -or $row.OwnerState -cne 'unclaimed') { throw 'row' }
            # 仅治理目录或主仓同级精确旧路径；应用 managed 目录永远不走 git remove。
            if (-not (Test-WgChildPath $full $Config.WorktreeHome) -and (Split-Path -Parent $full) -ine (Split-Path -Parent $Config.Repository)) { throw 'outside' }
            if ($full -ieq $Config.Repository -or $paths.ContainsKey($full) -or $branches.ContainsKey($row.Branch)) { throw 'duplicate' }
            Assert-WgLiteralBranch $Config $row.Branch
            $paths[$full]=$true; $branches[$row.Branch]=$true
        }
        [pscustomobject]@{ Hash=$hash; ObserveUntil=$grant.ObserveUntil; Rows=$rows }
    } catch { throw '历史授权验证失败；停止处置，不输出原始内容。' }
}

function Get-WgOpenPullRequests($Config) {
    if (Test-WgGiteaConfigured $Config) {
        return @(Get-WgGiteaOpenPullRequests $Config)
    }
    $ghRepo = Get-WgConfigString $Config 'GitHubRepository'
    if (-not $ghRepo) { return @() }
    $result = Invoke-WgProcess gh @('pr','list','--repo',$ghRepo,'--state','open','--limit','1000','--json','number,headRefName,headRefOid,baseRefName') $Config.Repository
    $items = @($result.Output | ConvertFrom-Json)
    if ($items.Count -ge 1000) { throw '开放 PR 结果可能截断，不能判定治理达标。' }
    return $items
}

function Get-WgRemoteClassification($Config, $Remote, [object[]]$Leases, [object[]]$Trees, [object[]]$OpenPullRequests) {
    if ($Remote.Branch -ceq $Config.BaseBranch) { return 'default' }
    $owners = @($Leases | Where-Object { $_.State -ceq 'active' -and $_.Branch -ceq $Remote.Branch -and $_.Owner -and $_.TaskId })
    $prs = @($OpenPullRequests | Where-Object { $_.headRefName -ceq $Remote.Branch -and $_.headRefOid -ceq $Remote.Head -and $_.baseRefName -ceq $Config.BaseBranch })
    if ($owners.Count -eq 1 -and $prs.Count -eq 1 -and @($Trees | Where-Object { $_.Path -ieq $owners[0].Path -and $_.Branch -ceq $Remote.Branch }).Count -eq 1) { return 'owned-inflight' }
    return 'action-required'
}

function Get-WgRow($Config, $Tree, [string]$BaseSha, [object[]]$PullRequests, [object[]]$PlanningOpenPullRequests, [switch]$UsePlanningSnapshot, [switch]$MergedSnapshotExhausted) {
    $reasons = [Collections.Generic.List[string]]::new()
    $lease = Get-WgLease $Config $Tree.Path
    $authorization = Get-WgLegacyAuthorization $Config
    $legacy = $null -eq $lease -and $null -ne $authorization -and @($authorization.Rows | Where-Object { $_.Path -ieq $Tree.Path -and $_.Branch -ceq $Tree.Branch -and $_.ExpectedHead -ceq $Tree.Head }).Count -eq 1
    $dirty = -1
    $ignored = @()
    $evidence = ''
    $checkFailed = $false
    $protectedRole = $Tree.Path -ieq $Config.Repository -or $Tree.Branch -eq $Config.BaseBranch
    $state = if ($protectedRole) { 'protected' } elseif ($lease) { $lease.State } elseif ($legacy) { 'legacy-authorized' } else { 'unclaimed' }
    $registrationInvalid = $Tree.Prunable -or -not (Test-Path -LiteralPath $Tree.Path -PathType Container)
    if ($protectedRole) { $reasons.Add('保护主检出/默认分支') }
    if (-not (Test-WgChildPath $Tree.Path $Config.WorktreeHome) -and -not $legacy) { $reasons.Add('不在自动回收路径内') }
    if ($Tree.Locked) { $reasons.Add('git worktree 已锁定') }
    if ($registrationInvalid) { $reasons.Add('目录缺失/登记异常，需人工修复') }
    if (-not $Tree.Branch) { $reasons.Add('detached HEAD，需单独保全') }
    if ($null -eq $lease) { if (-not $protectedRole -and -not $legacy) { $reasons.Add('尚未登记归属，不能推定已释放') } }
    elseif ($lease.State -ne 'released') { $reasons.Add("任务未释放：$($lease.Owner)") }
    elseif ($lease.Branch -cne $Tree.Branch -or $lease.Head -cne $Tree.Head) { $reasons.Add('释放后分支或 HEAD 已变化') }
    if ($reasons.Count -gt 0) {
        # 已判定不能回收的工作树无需再进入目录。Dirty=-1 表示未检查。
        return [pscustomobject]@{ Path=$Tree.Path; Branch=$Tree.Branch; Head=$Tree.Head; Dirty=-1; UnknownIgnored=@(); Evidence=''; CheckFailed=$false; RegistrationInvalid=$registrationInvalid; Owner=$(if($lease){$lease.Owner}else{''}); State=$state; Candidate=$false; Reasons=$reasons.ToArray() }
    }
    try {
        if ($reasons.Count -eq 0) {
            # 规划共用一轮只读快照；执行/最终检查不传开关，始终重新查当前PR。
            $open = if ($UsePlanningSnapshot) { @($PlanningOpenPullRequests) } else { @(Get-WgOpenPullRequests $Config) }
            if (@($open | Where-Object headRefName -CEQ $Tree.Branch).Count) { $reasons.Add('分支有开放 PR，保留现场') }
        }
        Assert-WgNoReparsePoint $Tree.Path
        $status = Get-WgStatus $Tree.Path
        $dirty = if ($status) { @($status.Split([char]0) | Where-Object { $_ }).Count } else { 0 }
        if ($dirty -gt 0) { $reasons.Add('存在 tracked/untracked 改动（含生成物）') }
        $ignored = @(Get-WgUnknownIgnored $Tree.Path $Config)
        if ($ignored.Count -gt 0) { $reasons.Add('存在非缓存 ignored 文件，须先迁移/保全') }
        if ($Tree.Branch) { $evidence = Get-WgMergeEvidence $Config $Tree.Head $BaseSha $PullRequests $Tree.Branch -MergedSnapshotExhausted:$MergedSnapshotExhausted }
        if (-not $evidence) { $reasons.Add('当前 SHA 缺少进入基线的充分证据') }
        if ($reasons.Count -eq 0 -and $Config.CheckProcesses -and @(Get-WgOccupants $Tree.Path).Count -gt 0) { $reasons.Add('存在使用该路径的开发进程') }
    } catch { $checkFailed = $true; $reasons.Add('检查失败：' + $_.Exception.Message) }
    [pscustomobject]@{ Path = $Tree.Path; Branch = $Tree.Branch; Head = $Tree.Head; Dirty = $dirty; UnknownIgnored = $ignored; Evidence = $evidence; CheckFailed = $checkFailed; RegistrationInvalid = $false; Owner = $(if ($lease) { $lease.Owner } else { '' }); State = $state; Candidate = ($reasons.Count -eq 0); Reasons = $reasons.ToArray() }
}

function New-WgPlan($Config, [switch]$Refresh) {
    $authorization = Get-WgLegacyAuthorization $Config
    $base = Get-WgBase $Config -Refresh:$Refresh
    $trees = @(Get-WgTrees $Config)
    $freeBranches = @()
    $leases = @()
    $leaseHome = Join-Path $Config.StateRoot 'leases'
    if (Test-Path -LiteralPath $leaseHome) { $leases = @(Get-ChildItem -LiteralPath $leaseHome -File -Filter '*.json' | ForEach-Object { Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json }) }
    $prs = @()
    $mergedExhausted = $false
    if ($authorization -or @($leases | Where-Object State -EQ 'released').Count -gt 0) {
        if (Test-WgGiteaConfigured $Config) {
            $batch = Get-WgGiteaClosedPullRequestBatch $Config -StartPage 1 -EndPage 6
            $prs = @($batch.PullRequests)
            $mergedExhausted = [bool]$batch.Exhausted
        } else {
            $prs = @(Get-WgMergedPullRequests $Config)
        }
    }
    $openPrs = @(Get-WgOpenPullRequests $Config)
    $rows = @($trees | ForEach-Object { Get-WgRow $Config $_ $base $prs -PlanningOpenPullRequests $openPrs -UsePlanningSnapshot -MergedSnapshotExhausted:$mergedExhausted })
    $refs = (Invoke-WgGit $Config.Repository @('for-each-ref', '--format=%(refname:short)%00%(objectname)%00', 'refs/heads/')).Output.Split([char]0)
    for ($i=0; $i -lt $refs.Count-1; $i+=2) {
        $parts = @($refs[$i].Trim(),$refs[$i+1].Trim())
        if (@($trees | Where-Object Branch -CEQ $parts[0]).Count -gt 0 -or $parts[0] -ceq $Config.BaseBranch) { continue }
        $lease = @($leases | Where-Object { $_.Branch -ceq $parts[0] -and $_.Head -ceq $parts[1] -and $_.State -eq 'released' -and (Test-WgChildPath $_.Path $Config.WorktreeHome) })
        $proof = if ($lease.Count -eq 1) { Get-WgMergeEvidence $Config $parts[1] $base $prs $parts[0] -MergedSnapshotExhausted:$mergedExhausted } else { '' }
        $open = @($openPrs | Where-Object headRefName -CEQ $parts[0]).Count -gt 0
        $freeBranches += [pscustomobject]@{ Branch = $parts[0]; Head = $parts[1]; Evidence = $proof; Candidate = ($lease.Count -eq 1 -and [bool]$proof -and -not $open); Reason = $(if ($lease.Count -ne 1) { '无唯一且已释放的任务登记' } elseif (-not $proof) { '当前 SHA 缺少合入证据' } elseif ($open) { '分支有开放 PR，保留现场' } else { '' }) }
    }
    $remote = (Invoke-WgGit $Config.Repository @('ls-remote','--heads','origin')).Output
    $remoteBranches = @($remote -split '\r?\n' | Where-Object { $_ } | ForEach-Object {
        if ($_ -notmatch '^([0-9a-f]{40,64})\s+refs/heads/(.+)$') { throw '远端引用格式异常，停止对账。' }
        [pscustomobject]@{ Branch=$Matches[2]; Head=$Matches[1] }
    })
    foreach ($remoteRow in $remoteBranches) { $remoteRow | Add-Member Classification (Get-WgRemoteClassification $Config $remoteRow $leases $trees $openPrs) }
    $releaseAges = @($leases | Where-Object {
        $releasedLease = $_
        $_.State -ceq 'released' -and (
            @($trees | Where-Object Path -IEQ $releasedLease.Path).Count -gt 0 -or
            @($freeBranches | Where-Object { $_.Branch -ceq $releasedLease.Branch -and $_.Head -ceq $releasedLease.Head }).Count -gt 0)
    } | ForEach-Object { ([DateTimeOffset]::Now - [DateTimeOffset]::Parse($_.UpdatedAt)).TotalHours })
    [pscustomobject]@{ SchemaVersion = 1; CreatedAt = [DateTimeOffset]::Now.ToString('o'); BaseSha = $base; Repository = $Config.Repository; AuthorizationHash=$(if($authorization){$authorization.Hash}else{''}); ReleasedOver24Hours=@($releaseAges | Where-Object { $_ -gt 24 }).Count; ReleasedOver72Hours=@($releaseAges | Where-Object { $_ -gt 72 }).Count; Worktrees = $rows; FreeBranches = $freeBranches; RemoteBranches=$remoteBranches; Candidates = @($rows | Where-Object Candidate).Count + @($freeBranches | Where-Object Candidate).Count }
}

function Save-WgRecovery($Config, [string]$Branch, [string]$Head, [string]$BaseSha) {
    if ((Invoke-WgGit $Config.Repository @('rev-parse','--verify',"refs/heads/$Branch")).Output.Trim() -cne $Head) { throw '保全前分支已变化，保留对象并重新核验。' }
    $id = [guid]::NewGuid().ToString('N')
    $root = Join-Path $Config.StateRoot 'recovery'
    Assert-WgSafeDestination $root
    [void][IO.Directory]::CreateDirectory($root)
    Assert-WgNoReparsePoint $root
    $bundle = ''
    $ancestor = Invoke-WgGit $Config.Repository @('merge-base','--is-ancestor',$Head,$BaseSha) -AllowFailure
    if ($ancestor.Code -eq 1) {
        # 只保存相对已获取基线的增量，避免每个条目打包整个仓库。
        $bundle = Join-Path $root "$id.bundle"
        [void](Invoke-WgGit $Config.Repository @('bundle','create',$bundle,"refs/heads/$Branch","^$BaseSha"))
        [void](Invoke-WgGit $Config.Repository @('bundle','verify',$bundle))
        $advertised=(Invoke-WgGit $Config.Repository @('bundle','list-heads',$bundle,"refs/heads/$Branch")).Output.Trim()
        if ($advertised -cne "$Head refs/heads/$Branch") { throw '恢复包实际 tip 与预期 SHA 不一致，保留对象并重新核验。' }
    } elseif ($ancestor.Code -ne 0) { throw '恢复点检查失败。' }
    if ((Invoke-WgGit $Config.Repository @('rev-parse','--verify',"refs/heads/$Branch")).Output.Trim() -cne $Head) { throw '保全期间分支已变化，保留对象并重新核验。' }
    Write-WgJson (Join-Path $root "$id.json") ([pscustomobject]@{ At=[DateTimeOffset]::Now.ToString('o'); Branch=$Branch; Head=$Head; BaseSha=$BaseSha; Bundle=$bundle })
    return $id
}

function Remove-WgReleasedBranch($Config, [string]$Branch, [string]$Head) {
    if ($Branch -ceq $Config.BaseBranch -or @(Get-WgTrees $Config | Where-Object Branch -CEQ $Branch).Count -gt 0) { throw '分支仍在检出或属于默认分支，禁止删除。' }
    if ((Invoke-WgGit $Config.Repository @('rev-parse','--verify',"refs/heads/$Branch")).Output.Trim() -cne $Head) { throw '分支 SHA 已变化，禁止删除。' }
    # 保留 Git 自带的 checked-out 分支保护，不用低级 update-ref 删除。
    $result = Invoke-WgGit $Config.Repository @('-c','core.abbrev=40','branch','-D','--',$Branch)
    if ($result.Output -notmatch '\(was ([0-9a-f]{40,64})\)') { throw '分支删除回执不可核验，检查恢复回执。' }
    $deletedHead = $Matches[1]
    if ($deletedHead -cne $Head) {
        # 防普通 Git 绕过登记并发推进：保全实际被删 tip，再尝试恢复名称。
        $recoveryRef = 'refs/worktree-governance/recovery/' + [guid]::NewGuid().ToString('N')
        [void](Invoke-WgGit $Config.Repository @('update-ref',$recoveryRef,$deletedHead))
        [void](Invoke-WgGit $Config.Repository @('update-ref',"refs/heads/$Branch",$deletedHead,('0' * $deletedHead.Length)) -AllowFailure)
        throw "检测到绕过登记的并发推进，实际提交已保全到 $recoveryRef；本轮告警。"
    }
}

function Set-WgLease($Config, [string]$Path, [string]$Owner, [string]$TaskId, [ValidateSet('active','released')][string]$State, [string]$AutoReleasedBy = '', [string]$AutoReleaseEvidence = '', [string]$ExpectedBranch = '', [string]$ExpectedHead = '') {
    if (-not $Owner.Trim() -or -not $TaskId.Trim()) { throw '必须提供真实会话标识 Owner 和任务标识 TaskId。' }
    $full = Get-WgFullPath $Path
    $tree = @(Get-WgTrees $Config | Where-Object { $_.Path -ieq $full })
    if ($tree.Count -ne 1 -or $full -ieq $Config.Repository -or -not $tree[0].Branch -or $tree[0].Branch -eq $Config.BaseBranch) { throw '只能登记独立功能工作树。' }
    if ($ExpectedBranch -and $tree[0].Branch -cne $ExpectedBranch) { throw '释放前工作树分支已变化，停止释放。' }
    if ($ExpectedHead -and $tree[0].Head -cne $ExpectedHead) { throw '释放前工作树 HEAD 已变化，停止释放。' }
    $old = Get-WgLease $Config $full
    if ($old -and ($old.Owner -cne $Owner -or $old.TaskId -cne $TaskId) -and $old.State -ne 'released') { throw '该工作树已有其他任务持有，禁止接管。' }
    if ($State -eq 'active' -and (Test-Path -LiteralPath (Join-Path $Config.StateRoot 'leases'))) {
        $other = @(Get-ChildItem -LiteralPath (Join-Path $Config.StateRoot 'leases') -Filter '*.json' -File | ForEach-Object { Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json } | Where-Object { $_.State -eq 'active' -and $_.TaskId -ceq $TaskId -and $_.Path -ine $full })
        if ($other.Count -gt 0) { throw '同一任务已有活跃工作树，禁止再开第二棵。' }
    }
    if ($State -eq 'released') {
        if (-not $old -or $old.Owner -cne $Owner -or $old.TaskId -cne $TaskId) { throw '只能由持有者释放自己的任务。' }
        if ((Get-WgStatus $full) -or @(Get-WgUnknownIgnored $full $Config).Count -gt 0) { throw '有未处理的修改或本地配置，不能释放。' }
        if ($Config.CheckProcesses -and @(Get-WgOccupants $full).Count -gt 0) { throw '先停止本任务的开发进程。' }
    }
    $lease = [pscustomobject]@{ SchemaVersion = 1; Path = $full; Branch = $tree[0].Branch; Head = $tree[0].Head; Owner = $Owner; TaskId = $TaskId; State = $State; UpdatedAt = [DateTimeOffset]::Now.ToString('o') }
    if ($State -eq 'released' -and $AutoReleasedBy) {
        $lease | Add-Member AutoReleasedBy $AutoReleasedBy -Force
        if ($AutoReleaseEvidence) { $lease | Add-Member AutoReleaseEvidence $AutoReleaseEvidence -Force }
    }
    Write-WgJson (Get-WgLeasePath $Config $full) $lease
    return $lease
}

function Get-WgBranchPullRequestEvidence($Config, [string]$Branch, [string]$Head, [string]$BaseSha, [object[]]$PullRequests) {
    if (-not $Branch -or -not $Head) { return $null }
    foreach ($pr in $PullRequests) {
        if ($null -eq $pr) { continue }
        if (-not $pr.PSObject.Properties['number'] -or $null -eq $pr.number) { continue }
        if (-not $pr.PSObject.Properties['headRefName'] -or [string]$pr.headRefName -cne $Branch) { continue }
        if (-not $pr.PSObject.Properties['headRefOid'] -or [string]$pr.headRefOid -cne $Head) { continue }
        if (-not $pr.PSObject.Properties['mergeCommit'] -or $null -eq $pr.mergeCommit -or -not $pr.mergeCommit.PSObject.Properties['oid'] -or -not $pr.mergeCommit.oid) { continue }
        if (-not $pr.PSObject.Properties['mergedAt'] -or [string]::IsNullOrWhiteSpace([string]$pr.mergedAt)) { continue }
        $parsedMergedAt = [DateTimeOffset]::MinValue
        if (-not [DateTimeOffset]::TryParse([string]$pr.mergedAt, [ref]$parsedMergedAt)) { continue }
        $merged = Invoke-WgGit $Config.Repository @('merge-base', '--is-ancestor', [string]$pr.mergeCommit.oid, $BaseSha) -AllowFailure
        if ($merged.Code -eq 0) {
            return [pscustomobject]@{
                Evidence = "pr#$($pr.number):$Head"
                MergedAt = $parsedMergedAt
            }
        }
        if ($merged.Code -ne 1) { throw 'PR 合并目标查询失败。' }
    }
    return $null
}

function Invoke-WgAutoReleaseMergedWorktrees($Config, $Plan) {
    # 仅对受管路径内的 active 工作树执行 8 重 fail-closed 校验；
    # 必须具备精确匹配当前分支名 + 当前 HEAD + 有效 mergedAt 且 lease.UpdatedAt <= mergedAt 的已合并 PR 证据
    # （绝不凭裸 ancestor 自动释租，同时防止 FF 合并后复建同 TaskId 或合入后显式重新 Start 被误删）。
    $receipts = [Collections.Generic.List[object]]::new()
    if (-not $Config.AutoReclaim -or -not (Test-WgAutoReleaseMergedPrEnabled $Config)) { return $receipts.ToArray() }
    if ([DateTimeOffset]::Now -lt [DateTimeOffset]::Parse($Config.ObserveUntil)) { return $receipts.ToArray() }
    if (-not (Test-WgPrSourceConfigured $Config)) { return $receipts.ToArray() }
    if (@($Plan.Worktrees | Where-Object RegistrationInvalid).Count -gt 0) { return $receipts.ToArray() }

    $activeCandidates = @($Plan.Worktrees | Where-Object {
        $_.State -ceq 'active' -and
        -not $_.RegistrationInvalid -and
        $_.Branch -and
        $_.Branch -cne $Config.BaseBranch -and
        (Test-WgChildPath $_.Path $Config.WorktreeHome)
    })
    if ($activeCandidates.Count -eq 0) { return $receipts.ToArray() }

    $base = Get-WgBase $Config
    $openPrs = @(Get-WgOpenPullRequests $Config)
    $useGitea = Test-WgGiteaConfigured $Config
    $mergedPrs = [Collections.Generic.List[object]]::new()
    $giteaExhausted = $true
    $giteaNextPage = 7
    if ($useGitea) {
        $firstBatch = Get-WgGiteaClosedPullRequestBatch $Config -StartPage 1 -EndPage 6
        foreach ($row in @($firstBatch.PullRequests)) { $mergedPrs.Add($row) }
        $giteaExhausted = [bool]$firstBatch.Exhausted
        $giteaNextPage = [int]$firstBatch.NextPage
    } else {
        foreach ($row in @(Get-WgMergedPullRequests $Config)) { $mergedPrs.Add($row) }
    }
    $giteaExtendedLoaded = $false
    $liveTrees = @(Get-WgTrees $Config)

    foreach ($cand in $activeCandidates) {
        try {
            $live = @($liveTrees | Where-Object { $_.Path -ieq $cand.Path })
            if ($live.Count -ne 1) { continue }
            $tree = $live[0]
            if ($tree.Locked -or $tree.Prunable -or -not $tree.Branch -or $tree.Branch -ceq $Config.BaseBranch) { continue }
            if ($tree.Path -ieq $Config.Repository -or -not (Test-WgChildPath $tree.Path $Config.WorktreeHome)) { continue }
            if (-not (Test-Path -LiteralPath $tree.Path -PathType Container)) { continue }

            $lease = Get-WgLease $Config $tree.Path
            if (-not $lease -or $lease.State -cne 'active' -or $lease.Branch -cne $tree.Branch) { continue }
            if (-not $lease.Owner -or -not $lease.TaskId) { continue }
            $leaseUpdatedAt = [DateTimeOffset]::MinValue
            if (-not $lease.PSObject.Properties['UpdatedAt'] -or -not [DateTimeOffset]::TryParse([string]$lease.UpdatedAt, [ref]$leaseUpdatedAt)) { continue }

            # 1. 分支仍有开放 PR 时保留现场
            if (@($openPrs | Where-Object headRefName -CEQ $tree.Branch).Count -gt 0) { continue }

            # 2. 先验证精确 PR 合入证据（Gitea 未见底时整轮最多续翻一次 7..20 页复用内存，防 N×20 放大全局锁）
            $prMatch = Get-WgBranchPullRequestEvidence $Config $tree.Branch $tree.Head $base $mergedPrs.ToArray()
            if (-not $prMatch) {
                if ($useGitea) {
                    if (-not $giteaExhausted -and -not $giteaExtendedLoaded -and $giteaNextPage -le 20) {
                        $extraBatch = Get-WgGiteaClosedPullRequestBatch $Config -StartPage $giteaNextPage -EndPage 20
                        foreach ($row in @($extraBatch.PullRequests)) { $mergedPrs.Add($row) }
                        $giteaExhausted = [bool]$extraBatch.Exhausted
                        $giteaExtendedLoaded = $true
                        $prMatch = Get-WgBranchPullRequestEvidence $Config $tree.Branch $tree.Head $base $mergedPrs.ToArray()
                    }
                } else {
                    $branchMerged = @(Get-WgMergedPullRequests $Config $tree.Branch)
                    $prMatch = Get-WgBranchPullRequestEvidence $Config $tree.Branch $tree.Head $base $branchMerged
                }
            }
            if (-not $prMatch) { continue }

            # 3. 租约更新时间必须早于或等于 PR 合入时间（防止 FF 合并后复建同 TaskId 或合入后显式重新 Start 被误删）
            if ($leaseUpdatedAt -gt $prMatch.MergedAt) { continue }

            # 4. 验证无符号链接、100% 干净、无非缓存未知 ignored、无活跃进程占用
            Assert-WgNoReparsePoint $tree.Path
            if (Get-WgStatus $tree.Path) { continue }
            if (@(Get-WgUnknownIgnored $tree.Path $Config).Count -gt 0) { continue }
            if ($Config.CheckProcesses -and @(Get-WgOccupants $tree.Path).Count -gt 0) { continue }

            # 5. 写租约前二次实时复核 HEAD/Branch/Lock 与开放 PR，并向 Set-WgLease 传入 ExpectedBranch/ExpectedHead 消除 TOCTOU
            $recheckTree = @(Get-WgTrees $Config | Where-Object { $_.Path -ieq $tree.Path })
            if ($recheckTree.Count -ne 1 -or $recheckTree[0].Locked -or $recheckTree[0].Branch -cne $tree.Branch -or $recheckTree[0].Head -cne $tree.Head) { continue }
            $freshOpen = @(Get-WgOpenPullRequests $Config)
            if (@($freshOpen | Where-Object headRefName -CEQ $tree.Branch).Count -gt 0) { continue }

            [void](Set-WgLease $Config $tree.Path ([string]$lease.Owner) ([string]$lease.TaskId) 'released' -AutoReleasedBy 'merged-pr' -AutoReleaseEvidence $prMatch.Evidence -ExpectedBranch $tree.Branch -ExpectedHead $tree.Head)
            $receipts.Add([pscustomobject]@{
                At       = [DateTimeOffset]::Now.ToString('o')
                Path     = $tree.Path
                Branch   = $tree.Branch
                Head     = $tree.Head
                Owner    = [string]$lease.Owner
                TaskId   = [string]$lease.TaskId
                Evidence = $prMatch.Evidence
                Outcome  = 'auto-released'
            })
        } catch {
            $receipts.Add([pscustomobject]@{
                At       = [DateTimeOffset]::Now.ToString('o')
                Path     = $cand.Path
                Branch   = $cand.Branch
                Head     = $cand.Head
                Owner    = $cand.Owner
                TaskId   = ''
                Evidence = ''
                Outcome  = 'auto-release-error'
                Detail   = $_.Exception.Message
            })
        }
    }
    return $receipts.ToArray()
}

function Move-WgIgnoredCaches($Config, [string]$Path, [string]$ReceiptId) {
    # 仅隔离 Git 已确认 ignored 的具名缓存；移动目录/文件本身，禁止递归清理其目标。
    $raw = (Invoke-WgGit $Path @('ls-files','--others','--ignored','--exclude-standard','--directory','-z')).Output
    $moves = @()
    $movedDirs = [Collections.Generic.List[string]]::new()
    $root = Join-Path $Config.StateRoot ("cache-quarantine/$ReceiptId")
    $candidates = @($raw.Split([char]0) | Where-Object {
        $_ -and (
            $_ -match $script:WgIgnoredCacheDirPattern -or
            $_ -match $script:WgIgnoredCacheFilePattern -or
            (Test-WgWarmupUnmodifiedCopy $Config $Path $_)
        )
    } | Sort-Object Length, { $_ })
    foreach ($relative in $candidates) {
        $source = Get-WgFullPath (Join-Path $Path $relative)
        if (-not (Test-WgChildPath $source $Path)) { throw '缓存路径越界。' }
        $coveredByMovedDir = $false
        foreach ($movedDir in $movedDirs) {
            if ($source.StartsWith($movedDir, [StringComparison]::OrdinalIgnoreCase)) { $coveredByMovedDir = $true; break }
        }
        if ($coveredByMovedDir) { continue }
        Assert-WgNoReparsePoint (Split-Path -Parent $source)
        if ((Invoke-WgGit $Path @('ls-files','--',$relative)).Output) { throw '缓存含 tracked 文件，禁止隔离。' }
        $destination = Join-Path $root $relative.TrimEnd('/')
        Assert-WgSafeDestination $destination
        if ([IO.Path]::GetPathRoot($source) -ine [IO.Path]::GetPathRoot($destination)) { throw '缓存只允许同卷隔离。' }
        if (Test-Path -LiteralPath $destination) { throw '隔离目标已存在。' }
        [void][IO.Directory]::CreateDirectory((Split-Path -Parent $destination))
        $entry = [pscustomobject]@{ Source=$source; Destination=$destination; State='pending' }
        $moves += $entry
        Write-WgJson (Join-Path $root 'receipt.json') $moves
        if (Test-Path -LiteralPath $source -PathType Container) {
            [IO.Directory]::Move($source,$destination)
            $movedDirs.Add($source + [IO.Path]::DirectorySeparatorChar)
        } else {
            [IO.File]::Move($source,$destination)
        }
        $entry.State='quarantined'
        Write-WgJson (Join-Path $root 'receipt.json') $moves
    }
    return $moves
}

function Complete-WgInterruptedRemoval($Config, $Row, [string]$ReceiptId) {
    # 只修复本次已保全删除产生的异常登记；残留文件全部隔离，不递归强删。
    $saved = Get-Content -LiteralPath (Join-Path $Config.StateRoot "recovery/$ReceiptId.json") -Raw | ConvertFrom-Json
    if ($saved.Head -cne $Row.Head -or $saved.Branch -cne $Row.Branch) { throw '恢复凭据不匹配。' }
    if (-not (Test-WgChildPath $Row.Path $Config.WorktreeHome) -or $Row.Branch -ceq $Config.BaseBranch) { throw '不是允许修复的功能树。' }
    $lease = Get-WgLease $Config $Row.Path
    if (-not $lease -or $lease.State -cne 'released' -or $lease.Head -cne $Row.Head -or $lease.Branch -cne $Row.Branch) { throw '释放凭据已变化。' }
    if (Test-Path -LiteralPath (Join-Path $Row.Path '.git')) { throw '工作树仍有效，不自动修复。' }
    $invalid = @(Get-WgTrees $Config | Where-Object { $_.Prunable -or -not (Test-Path -LiteralPath $_.Path) })
    if ($invalid.Count -ne 1 -or $invalid[0].Path -ine $Row.Path -or -not $invalid[0].Prunable -or $invalid[0].Locked -or $invalid[0].Head -cne $Row.Head -or $invalid[0].Branch -cne $Row.Branch) { throw '存在其他或不匹配的异常登记，不执行 prune。' }
    if (@(Get-WgOccupants $Row.Path).Count -or @(Get-WgOpenPullRequests $Config | Where-Object headRefName -CEQ $Row.Branch).Count) { throw '出现占用或开放PR。' }
    $base = Get-WgBase $Config
    if (-not (Get-WgMergeEvidence $Config $Row.Head $base @(Get-WgMergedPullRequests $Config) $Row.Branch)) { throw '中断修复仍须精确合入证据。' }
    $root = Join-Path $Config.StateRoot "partial-removal/$ReceiptId"
    $destination = Join-Path $root 'tree'
    Assert-WgSafeDestination $destination
    if (Test-Path -LiteralPath $destination) { throw '残留隔离目标已存在，按回执人工续接。' }
    $record = [pscustomobject]@{ Source=$Row.Path; Destination=$destination; Branch=$Row.Branch; Head=$Row.Head; RecoveryReceiptId=$ReceiptId; State='pending' }
    Write-WgJson (Join-Path $root 'receipt.json') $record
    if (Test-Path -LiteralPath $Row.Path) {
        Assert-WgNoReparsePoint $Row.Path
        if ([IO.Path]::GetPathRoot($Row.Path) -ine [IO.Path]::GetPathRoot($destination)) { throw '残留只允许同卷隔离。' }
        [IO.Directory]::Move($Row.Path,$destination)
    }
    $record.State='preserved'
    Write-WgJson (Join-Path $root 'receipt.json') $record
    # 全局 prune 没有单路径参数，因此只允许异常集合恰好等于本次明确授权的一个对象。
    $invalid = @(Get-WgTrees $Config | Where-Object { $_.Prunable -or -not (Test-Path -LiteralPath $_.Path) })
    $currentLease = Get-WgLease $Config $Row.Path
    if ($invalid.Count -ne 1 -or $invalid[0].Path -ine $Row.Path -or $invalid[0].Head -cne $Row.Head -or $invalid[0].Branch -cne $Row.Branch -or $invalid[0].Locked -or $currentLease.State -cne 'released' -or $currentLease.UpdatedAt -ne $lease.UpdatedAt) { throw '修复前现场或归属变化，保全隔离资料并停止。' }
    [void](Invoke-WgGit $Config.Repository @('worktree','prune','--dry-run','--verbose','--expire','now'))
    [void](Invoke-WgGit $Config.Repository @('worktree','prune','--expire','now'))
    if (@(Get-WgTrees $Config | Where-Object Path -IEQ $Row.Path).Count) { throw '本次登记仍未退出。' }
    $record.State='registration-removed'
    Write-WgJson (Join-Path $root 'receipt.json') $record
}

function Invoke-WgExecute($Config, $Plan) {
    $authorization = Get-WgLegacyAuthorization $Config
    $currentHash = if ($authorization) { $authorization.Hash } else { '' }
    if (-not $Plan.PSObject.Properties['AuthorizationHash'] -or $Plan.AuthorizationHash -cne $currentHash) { throw '计划的历史授权已变化，重新生成计划。' }
    if ($Plan.Repository -ine $Config.Repository) { throw '计划属于其他仓库。' }
    $planAge = ([DateTimeOffset]::Now - [DateTimeOffset]::Parse($Plan.CreatedAt)).TotalMinutes
    if ($planAge -gt 15 -or $planAge -lt -1) { throw '计划时间无效或超过 15 分钟，必须重新扫描。' }
    if ([DateTimeOffset]::Now -lt [DateTimeOffset]::Parse($Config.ObserveUntil)) { throw '仍在只读观察期，禁止执行回收。' }
    if ($authorization -and [DateTimeOffset]::Now -lt [DateTimeOffset]::Parse($authorization.ObserveUntil)) { throw '仍在历史授权只读观察期。' }
    if ((Get-WgBase $Config) -cne $Plan.BaseSha) { throw '远端基线已变化，请重新扫描。' }
    $receipts = [Collections.Generic.List[object]]::new()
    $prs = @(Get-WgMergedPullRequests $Config)
    foreach ($row in @($Plan.Worktrees | Where-Object Candidate)) {
        $outcome = 'failed'
        $stage = 'verify'
        $receiptId = $null
        $reason = ''
        try {
            $live = @(Get-WgTrees $Config | Where-Object { $_.Path -ieq $row.Path })
            if ($live.Count -ne 1 -or $live[0].Head -cne $row.Head -or $live[0].Branch -cne $row.Branch) { $outcome='skipped'; throw '计划生成后工作树已变化。' }
            $check = Get-WgRow $Config $live[0] $Plan.BaseSha $prs
            if ($check.CheckFailed) { $outcome = 'failed' }
            if (-not $check.Candidate) { if (-not $check.CheckFailed) { $outcome='skipped' }; throw ($check.Reasons -join '；') }
            $outcome = 'failed'
            $stage = 'recovery'
            $receiptId = Save-WgRecovery $Config $row.Branch $row.Head $Plan.BaseSha
            # 最后再读一次；不自动 unlock，不 --force，不递归强删。
            $stage = 'final-verify'
            $finalTree = @(Get-WgTrees $Config | Where-Object Path -IEQ $row.Path)
            if ($finalTree.Count -ne 1 -or $finalTree[0].Head -cne $row.Head -or $finalTree[0].Branch -cne $row.Branch) { throw '最终 HEAD/分支核验不一致。' }
            $finalCheck = Get-WgRow $Config $finalTree[0] $Plan.BaseSha $prs
            if (-not $finalCheck.Candidate) { throw ('最终核验不一致：' + ($finalCheck.Reasons -join '；')) }
            $stage = 'cache-quarantine'
            [void](Move-WgIgnoredCaches $Config $row.Path $receiptId)
            $afterCache = @(Get-WgTrees $Config | Where-Object Path -IEQ $row.Path)
            if ($afterCache.Count -ne 1 -or $afterCache[0].Head -cne $row.Head -or $afterCache[0].Branch -cne $row.Branch) { throw '缓存隔离后工作树已变化。' }
            $afterCacheRow = Get-WgRow $Config $afterCache[0] $Plan.BaseSha $prs
            if (-not $afterCacheRow.Candidate) { throw ('缓存隔离后核验不通过：' + ($afterCacheRow.Reasons -join '；')) }
            $stage = 'worktree-remove'
            $removeTimeout = if ($Config.PSObject.Properties['RemoveTimeoutSeconds']) { [int]$Config.RemoveTimeoutSeconds } else { 600 }
            try { [void](Invoke-WgGit $Config.Repository @('worktree', 'remove', '--', $row.Path) -TimeoutSeconds $removeTimeout) }
            catch {
                $nativeFailure = $_.Exception.Message
                try { [void](Complete-WgInterruptedRemoval $Config $row $receiptId) }
                catch { throw ($nativeFailure + '；中断回收未修复：' + $_.Exception.Message) }
            }
            $outcome = 'removed-worktree'
            $stage = 'branch-remove'
            Remove-WgReleasedBranch $Config $row.Branch $row.Head
            $outcome = 'removed-worktree-and-branch'
            $stage = 'complete'
            $reason = "恢复回执 $receiptId"
        } catch { $reason = $_.Exception.Message }
        $receipts.Add([pscustomobject]@{ At = [DateTimeOffset]::Now.ToString('o'); Path = $row.Path; Branch = $row.Branch; Head = $row.Head; Outcome = $outcome; Stage = $stage; RecoveryReceiptId = $receiptId; Detail = $reason })
        if ($outcome -eq 'failed' -and $stage -eq 'worktree-remove' -and @(Get-WgTrees $Config | Where-Object { $_.Prunable -or -not (Test-Path -LiteralPath $_.Path) }).Count -gt 0) {
            # 若中断移除未自动修复并留下异常登记，立即停止同批后续工作树移除，避免连环扩大异常范围。
            break
        }
    }
    foreach ($row in @($Plan.FreeBranches | Where-Object Candidate)) {
        $outcome = 'failed'
        $stage = 'verify'
        $receiptId = $null
        try {
            # 游离分支也必须重查归属、SHA 与合入证据，不继承历史 MERGED 名称。
            $fresh = New-WgPlan $Config
            $check = @($fresh.FreeBranches | Where-Object { $_.Branch -ceq $row.Branch -and $_.Head -ceq $row.Head -and $_.Candidate })
            if ($check.Count -ne 1 -or $fresh.BaseSha -cne $Plan.BaseSha) { $outcome='skipped'; throw '游离分支最终核验不一致。' }
            $outcome = 'failed'
            $stage = 'recovery'
            $receiptId = Save-WgRecovery $Config $row.Branch $row.Head $Plan.BaseSha
            $stage = 'branch-remove'
            Remove-WgReleasedBranch $Config $row.Branch $row.Head
            $outcome = 'removed-branch'
            $stage = 'complete'
            $reason = "恢复回执 $receiptId"
        } catch { $reason = $_.Exception.Message }
        $receipts.Add([pscustomobject]@{ At=[DateTimeOffset]::Now.ToString('o'); Path=''; Branch=$row.Branch; Head=$row.Head; Outcome=$outcome; Stage=$stage; RecoveryReceiptId=$receiptId; Detail=$reason })
    }
    return $receipts.ToArray()
}

function Read-WgHealth($Config) {
    $path = Join-Path $Config.StateRoot 'health.json'
    if (Test-Path -LiteralPath $path) { return Get-Content -LiteralPath $path -Raw | ConvertFrom-Json }
    return [pscustomobject]@{}
}

function Set-WgPhaseHealth($Health, [ValidateSet('Scan','Reclaim')][string]$Phase, [string]$ErrorMessage, [switch]$Skipped) {
    $now = [DateTimeOffset]::Now.ToString('o')
    $successKey = "Last${Phase}SuccessAt"
    if (-not $Health.PSObject.Properties[$successKey]) { $Health | Add-Member $successKey $null }
    if (-not $ErrorMessage -and -not $Skipped) { $Health.$successKey = $now }
    $status = if ($ErrorMessage) { 'failed' } elseif ($Skipped) { 'skipped' } else { 'healthy' }
    $Health | Add-Member "Last${Phase}AttemptAt" $now -Force
    $Health | Add-Member "Last${Phase}Error" $ErrorMessage -Force
    $Health | Add-Member "${Phase}Status" $status -Force
}

function Get-WgReclaimError([object[]]$Receipts) {
    $failed = @($Receipts | Where-Object Outcome -In @('failed','removed-worktree')).Count
    if ($failed) { "回收失败/部分完成 $failed 项；查看执行回执" }
}

function Get-WgAutoReleaseError([object[]]$AutoReleases) {
    $failed = @($AutoReleases | Where-Object Outcome -EQ 'auto-release-error').Count
    if ($failed) { "自动释租失败 $failed 项；查看报告回执" }
}

function Set-WgHealthSummary($Health) {
    if (-not $Health.PSObject.Properties['ScanStatus']) {
        $Health | Add-Member ScanStatus 'not-run'
        $Health | Add-Member LastScanAttemptAt $null
        $Health | Add-Member LastScanSuccessAt $null
        $Health | Add-Member LastScanError ''
    }
    if (-not $Health.PSObject.Properties['ReclaimStatus']) {
        $Health | Add-Member ReclaimStatus 'not-run'
        $Health | Add-Member LastReclaimAttemptAt $null
        $Health | Add-Member LastReclaimSuccessAt $null
        $Health | Add-Member LastReclaimError ''
    }
    $errorSummary = (@($Health.LastScanError, $Health.LastReclaimError) | Where-Object { $_ }) -join '；'
    $Health | Add-Member LastAttemptAt ([DateTimeOffset]::Now.ToString('o')) -Force
    if ($Health.LastScanSuccessAt -or -not $Health.PSObject.Properties['LastSuccessAt']) {
        $Health | Add-Member LastSuccessAt $Health.LastScanSuccessAt -Force
    }
    $Health | Add-Member LastError $errorSummary -Force
    $Health | Add-Member ExecutionStatus $(if ($errorSummary) { 'failed' } else { 'healthy' }) -Force
}

function Save-WgCommandFailure($Config, [string]$Action, [string]$ErrorMessage) {
    # 登记命令的校验拒绝保留独立回执，不覆盖周期对账/回收的健康状态。
    $receipt = [pscustomobject]@{ At=[DateTimeOffset]::Now.ToString('o'); Action=$Action; Outcome='failed'; Error=$ErrorMessage }
    $receiptName = (Get-Date -Format 'yyyyMMdd-HHmmss-fff') + '-' + [guid]::NewGuid().ToString('N') + '.json'
    Write-WgJson (Join-Path $Config.ReportRoot "commands/$receiptName") $receipt
}

function Save-WgOperationFailure($Config, [string]$Phase, [string]$ErrorMessage, [object[]]$Receipts) {
    $health = Read-WgHealth $Config
    if ($Receipts.Count) {
        Set-WgPhaseHealth $health Reclaim (Get-WgReclaimError $Receipts) -Skipped:(-not @($Receipts | Where-Object Outcome -NE 'skipped').Count)
        $name = (Get-Date -Format 'yyyyMMdd-HHmmss-fff') + '-reclaim.json'
        Write-WgJson (Join-Path $Config.ReportRoot $name) ([pscustomobject]@{ Receipts=$Receipts; Error=$ErrorMessage })
    }
    Set-WgPhaseHealth $health $Phase $ErrorMessage
    Set-WgHealthSummary $health
    $health | Add-Member ConvergenceStatus 'action-required' -Force
    $health | Add-Member MeaningfulChange $true -Force
    Write-WgJson (Join-Path $Config.StateRoot 'health.json') $health
}

function Save-WgReport($Config, $Plan, [object[]]$Receipts = @(), [object[]]$AutoReleases = @()) {
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
    Write-WgJson (Join-Path $Config.ReportRoot "$stamp.json") ([pscustomobject]@{ Plan = $Plan; Receipts = $Receipts; AutoReleases = $AutoReleases })
    Write-WgJson (Join-Path $Config.StateRoot 'latest-plan.json') $Plan
    $health = Read-WgHealth $Config
    $healthPath = Join-Path $Config.StateRoot 'health.json'
    $oldHash = if ($health.PSObject.Properties['Fingerprint']) { $health.Fingerprint }
    $oldError = if ($health.PSObject.Properties['LastError']) { $health.LastError }
    $signature = ((@($Plan.Worktrees | ForEach-Object { "$($_.Path)|$($_.Head)|$($_.State)|$($_.Reasons -join ',')" }) + @($Plan.FreeBranches | ForEach-Object { "$($_.Branch)|$($_.Head)|$($_.Candidate)|$($_.Reason)" }) + @($Plan.RemoteBranches | ForEach-Object { "remote|$($_.Branch)|$($_.Head)|$($_.Classification)" })) -join "`n")
    $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($signature)))
    $failed = @($Plan.Worktrees | Where-Object CheckFailed).Count
    $autoReleaseError = Get-WgAutoReleaseError $AutoReleases
    $scanError = (@($(if ($failed) { "扫描失败 $failed 项；查看规划报告" }), $autoReleaseError) | Where-Object { $_ }) -join '；'
    Set-WgPhaseHealth $health Scan $scanError
    if ($Receipts.Count) {
        Set-WgPhaseHealth $health Reclaim (Get-WgReclaimError $Receipts) -Skipped:(-not @($Receipts | Where-Object Outcome -NE 'skipped').Count)
    }
    Set-WgHealthSummary $health
    $health | Add-Member Worktrees @($Plan.Worktrees).Count -Force
    $health | Add-Member Candidates $Plan.Candidates -Force
    $health | Add-Member Unclaimed @($Plan.Worktrees | Where-Object State -eq 'unclaimed').Count -Force
    $health | Add-Member Fingerprint $hash -Force
    $health | Add-Member MeaningfulChange ($oldHash -cne $hash -or $oldError -cne $health.LastError) -Force
    $health | Add-Member ObserveUntil $Config.ObserveUntil -Force
    $nonDefault=@($Plan.RemoteBranches|Where-Object Branch -CNE $Config.BaseBranch).Count
    $remoteBacklog=@($Plan.RemoteBranches|Where-Object { $_.Branch -cne $Config.BaseBranch -and (-not $_.PSObject.Properties['Classification'] -or $_.Classification -cne 'owned-inflight') }).Count
    $released=@($Plan.Worktrees|Where-Object State -EQ 'released').Count
    $root=Split-Path -Parent $Config.Repository
    $legacy=@($Plan.Worktrees|Where-Object { (Split-Path -Parent $_.Path) -ieq $root -and $_.Path -ine $Config.Repository }).Count
    $legacyAuthorized=@($Plan.Worktrees|Where-Object State -EQ 'legacy-authorized').Count
    $invalidRegistrations=@($Plan.Worktrees|Where-Object RegistrationInvalid).Count
    $health|Add-Member -NotePropertyName InvalidWorktreeRegistrations -NotePropertyValue $invalidRegistrations -Force
    $health|Add-Member -NotePropertyName ConvergenceStatus -NotePropertyValue $(if($health.LastError -or $health.Unclaimed -or $remoteBacklog -or $released -or $legacyAuthorized -or $legacy -or $invalidRegistrations -or $Plan.FreeBranches.Count){'action-required'}else{'compliant'}) -Force
    $health|Add-Member -NotePropertyName RemoteBranchBacklog -NotePropertyValue $remoteBacklog -Force
    $health|Add-Member -NotePropertyName OwnedInFlightRemoteBranches -NotePropertyValue ($nonDefault-$remoteBacklog) -Force
    $health|Add-Member -NotePropertyName LegacyAuthorizedBacklog -NotePropertyValue $legacyAuthorized -Force
    $health|Add-Member -NotePropertyName ReleasedOver24Hours -NotePropertyValue $Plan.ReleasedOver24Hours -Force
    $health|Add-Member -NotePropertyName ReleasedOver72Hours -NotePropertyValue $Plan.ReleasedOver72Hours -Force
    $health|Add-Member -NotePropertyName RemoteNonDefaultBranches -NotePropertyValue $nonDefault -Force
    $health|Add-Member -NotePropertyName ReleasedBacklog -NotePropertyValue $released -Force
    $health|Add-Member -NotePropertyName LegacyRootWorktrees -NotePropertyValue $legacy -Force
    Write-WgJson $healthPath $health
    return $health
}

Export-ModuleMember -Function *-Wg*
