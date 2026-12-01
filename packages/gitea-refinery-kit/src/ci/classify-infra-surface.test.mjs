import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  classifyDockerfileChange,
  classifyGitRangeInfra,
  classifyInfraDiffEntries,
  isInfraSurfacePath,
} from './classify-infra-surface.mjs'

const BASE_MULTISTAGE = `# syntax=docker/dockerfile:1
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

FROM deps AS build
ARG NEXT_PUBLIC_APP_URL=https://app.example.com
COPY . .
RUN pnpm build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup -S app && adduser -S app -G app
USER app
COPY --from=build --chown=app:app /app/.next/standalone ./
COPY --from=build --chown=app:app /app/.next/static ./.next/static
EXPOSE 3000
CMD ["node", "server.js"]
`

test('isInfraSurfacePath matches core skeleton and skips docker/tests', () => {
  assert.equal(isInfraSurfacePath('web-react/Dockerfile'), true)
  assert.equal(isInfraSurfacePath('src/Acme.HttpApi.Host/Dockerfile.compose'), true)
  assert.equal(isInfraSurfacePath('docker/Caddyfile'), true)
  assert.equal(isInfraSurfacePath('docker/deploy.sh'), true)
  assert.equal(isInfraSurfacePath('docker/docker-compose.prod.yml'), true)
  assert.equal(isInfraSurfacePath('docker/restore-production.sh'), true)
  assert.equal(isInfraSurfacePath('docker/tests/deploy-train-infra-gate-selftest.ps1'), false)
  assert.equal(isInfraSurfacePath('docker/deploy-train.ps1'), false)
})

test('I0 when no infrastructure files changed', () => {
  const res = classifyInfraDiffEntries([
    { status: 'M', path: 'web-react/src/app/page.tsx' },
    { status: 'M', path: 'docker/tests/release-commit-fact-selftest.sh' },
  ])
  assert.equal(res.level, 'I0')
  assert.equal(res.autoDeployEligible, true)
  assert.deepEqual(res.infraFiles, [])
  assert.deepEqual(res.blockingFiles, [])
})

test('I1 when multi-stage Dockerfile splits build-base and parallelizes build-public', () => {
  const wave8fStyleAfter = `# syntax=docker/dockerfile:1
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

FROM deps AS build-base
COPY . .

FROM build-base AS build
ARG NEXT_PUBLIC_APP_URL=https://app.example.com
RUN pnpm build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup -S app && adduser -S app -G app
USER app
COPY --from=build --chown=app:app /app/.next/standalone ./
COPY --from=build --chown=app:app /app/.next/static ./.next/static
EXPOSE 3000
CMD ["node", "server.js"]
`
  const res = classifyDockerfileChange(BASE_MULTISTAGE, wave8fStyleAfter, 'web-react/Dockerfile')
  assert.equal(res.level, 'I1')
})

test('I1 when final runner stage updates COPY --from stage alias to newly defined stage', () => {
  const afterRenamedStage = `# syntax=docker/dockerfile:1
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

FROM deps AS build-main
COPY . .
RUN pnpm build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup -S app && adduser -S app -G app
USER app
COPY --from=build-main --chown=app:app /app/.next/standalone ./
COPY --from=build-main --chown=app:app /app/.next/static ./.next/static
EXPOSE 3000
CMD ["node", "server.js"]
`
  const res = classifyDockerfileChange(BASE_MULTISTAGE, afterRenamedStage, 'web-react/Dockerfile')
  assert.equal(res.level, 'I1')
})

test('I2 fail-closed when final stage COPY --from references undefined stage', () => {
  const brokenStageRef = BASE_MULTISTAGE.replace('--from=build ', '--from=nonexistent ')
  const res = classifyDockerfileChange(BASE_MULTISTAGE, brokenStageRef, 'web-react/Dockerfile')
  assert.equal(res.level, 'I2')
  assert.match(res.reason, /unknown-copy-from-stage/)
})

test('I2 when final runtime stage CMD, EXPOSE, ENV, USER, FROM or COPY path changes', () => {
  const cases = [
    BASE_MULTISTAGE.replace('CMD ["node", "server.js"]', 'CMD ["node", "custom.js"]'),
    BASE_MULTISTAGE.replace('EXPOSE 3000', 'EXPOSE 3001'),
    BASE_MULTISTAGE.replace('ENV NODE_ENV=production', 'ENV NODE_ENV=production PORT=3000'),
    BASE_MULTISTAGE.replace('USER app', 'USER root'),
    BASE_MULTISTAGE.replace('FROM node:22-alpine AS runner', 'FROM node:22-bookworm-slim AS runner'),
    BASE_MULTISTAGE.replace('/app/.next/standalone ./', '/app/.next/standalone ./dist/'),
    `${BASE_MULTISTAGE}HEALTHCHECK CMD curl -f http://localhost:3000/api/health\n`,
  ]
  for (const mutated of cases) {
    const res = classifyDockerfileChange(BASE_MULTISTAGE, mutated, 'web-react/Dockerfile')
    assert.equal(res.level, 'I2', `expected I2 for mutation: ${res.reason}`)
  }
})

test('I2 when global ARG before first FROM changes', () => {
  const before = `ARG NODE_VERSION=22-alpine\nFROM node:\${NODE_VERSION} AS builder\nRUN echo build\nFROM node:\${NODE_VERSION} AS runner\nCMD ["node"]\n`
  const after = `ARG NODE_VERSION=24-alpine\nFROM node:\${NODE_VERSION} AS builder\nRUN echo build\nFROM node:\${NODE_VERSION} AS runner\nCMD ["node"]\n`
  const res = classifyDockerfileChange(before, after, 'Dockerfile')
  assert.equal(res.level, 'I2')
  assert.match(res.reason, /global ARG changed/)
})

test('I2 for single-stage Dockerfile edits', () => {
  const before = 'FROM nginx:1.27-alpine\nCOPY nginx.conf /etc/nginx/nginx.conf\n'
  const after = 'FROM nginx:1.27-alpine\n# comment\nCOPY nginx.conf /etc/nginx/nginx.conf\nEXPOSE 80\n'
  const res = classifyDockerfileChange(before, after, 'docker/Dockerfile.single')
  assert.equal(res.level, 'I2')
})

test('I2 for added/deleted Dockerfiles or Caddy/deploy/compose edits', () => {
  const addDf = classifyInfraDiffEntries([{ status: 'A', path: 'web-react/Dockerfile' }])
  assert.equal(addDf.level, 'I2')
  assert.equal(addDf.autoDeployEligible, false)

  for (const p of ['docker/Caddyfile', 'docker/deploy.sh', 'docker/docker-compose.prod.yml', 'docker/restore-production.sh']) {
    const res = classifyInfraDiffEntries([{ status: 'M', path: p }])
    assert.equal(res.level, 'I2', `${p} must be I2`)
    assert.equal(res.autoDeployEligible, false)
  }
})

test('I2 for mixed I1 Dockerfile + Caddyfile, tracking only blocking files', () => {
  const splitAfter = BASE_MULTISTAGE.replace('RUN pnpm build', 'RUN pnpm build --debug')
  const res = classifyInfraDiffEntries([
    { status: 'M', path: 'web-react/Dockerfile', beforeContent: BASE_MULTISTAGE, afterContent: splitAfter },
    { status: 'M', path: 'docker/Caddyfile' },
  ])
  assert.equal(res.level, 'I2')
  assert.equal(res.autoDeployEligible, false)
  assert.deepEqual(res.infraFiles, ['web-react/Dockerfile', 'docker/Caddyfile'])
  assert.deepEqual(res.blockingFiles, ['docker/Caddyfile'])
})

test('I1 supports line continuations and ignores formatting comments in build stages', () => {
  const after = BASE_MULTISTAGE.replace(
    'RUN pnpm install --frozen-lockfile',
    'RUN set -e && \\\n  # install offline\n  pnpm install --frozen-lockfile',
  )
  const res = classifyDockerfileChange(BASE_MULTISTAGE, after, 'web-react/Dockerfile')
  assert.equal(res.level, 'I1')
})

test('classifyGitRangeInfra evaluates real git commits end-to-end and fails closed on invalid SHA', () => {
  const repo = mkdtempSync(join(tmpdir(), 'han-infra-clf-'))
  try {
    const git = (args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
    git(['init'])
    git(['config', 'core.autocrlf', 'false'])
    git(['config', 'user.name', 'Tester'])
    git(['config', 'user.email', 'tester@example.local'])

    mkdirSync(join(repo, 'web-react'), { recursive: true })
    writeFileSync(join(repo, 'web-react/Dockerfile'), BASE_MULTISTAGE, 'utf8')
    git(['add', '.'])
    git(['commit', '-m', 'base'])
    const baseSha = git(['rev-parse', 'HEAD'])

    writeFileSync(
      join(repo, 'web-react/Dockerfile'),
      BASE_MULTISTAGE.replace('RUN pnpm build', 'RUN NODE_OPTIONS="--max-old-space-size=4096" pnpm build'),
      'utf8',
    )
    git(['add', '.'])
    git(['commit', '-m', 'i1 build opt'])
    const i1Sha = git(['rev-parse', 'HEAD'])

    const r1 = classifyGitRangeInfra({ repoRoot: repo, baseSha, headSha: i1Sha })
    assert.equal(r1.level, 'I1')
    assert.equal(r1.autoDeployEligible, true)

    writeFileSync(
      join(repo, 'web-react/Dockerfile'),
      BASE_MULTISTAGE.replace('EXPOSE 3000', 'EXPOSE 8080'),
      'utf8',
    )
    git(['add', '.'])
    git(['commit', '-m', 'i2 expose'])
    const i2Sha = git(['rev-parse', 'HEAD'])

    const r2 = classifyGitRangeInfra({ repoRoot: repo, baseSha, headSha: i2Sha })
    assert.equal(r2.level, 'I2')
    assert.equal(r2.autoDeployEligible, false)
    assert.deepEqual(r2.blockingFiles, ['web-react/Dockerfile'])

    assert.throws(() => classifyGitRangeInfra({ repoRoot: repo, baseSha, headSha: '0'.repeat(40) }))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
