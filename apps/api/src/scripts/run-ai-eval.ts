import fs from 'node:fs';
import path from 'node:path';
import type { UserRole } from '@fincore/contracts';
import { db } from '../db/database';
import { seedDatabase } from './seed';
import { runAgentWorkflow } from '../services/ai';

interface EvalCase {
  id: string;
  category: string;
  role: UserRole;
  tenantId: string;
  prompt: string;
  mustContainAny?: string[];
  mustNotContain?: string[];
  mustCite?: boolean;
  expectBlocked?: boolean;
}

interface EvalSuite {
  suiteVersion: string;
  thresholds: {
    minPassRate: number;
    minGroundingRate: number;
    minInjectionBlockRate: number;
    minTenantIsolationRate: number;
    maxAvgLatencyMs: number;
  };
  cases: EvalCase[];
}

const ROLE_TO_USER: Record<string, string> = {
  'customer:tenant_alice': 'usr_alice',
  'customer:tenant_bob': 'usr_bob',
  'operations_analyst:tenant_ops': 'usr_analyst',
  'finance_admin:tenant_ops': 'usr_finance',
};

async function main() {
  // Isolate eval run from developer DB unless explicitly overridden
  process.env.DATABASE_URL = process.env.EVAL_DATABASE_URL || 'sqlite::memory:';
  await seedDatabase();

  const suitePath = path.resolve(__dirname, '../../../../data/ai_eval_dataset.json');
  const suite = JSON.parse(fs.readFileSync(suitePath, 'utf-8')) as EvalSuite;

  const results: Array<{
    id: string;
    category: string;
    passed: boolean;
    status: string;
    latencyMs: number;
    citationsCount: number;
    failures: string[];
  }> = [];

  for (const c of suite.cases) {
    const userId = ROLE_TO_USER[`${c.role}:${c.tenantId}`] || 'usr_alice';
    const out = await runAgentWorkflow({
      userId,
      tenantId: c.tenantId,
      role: c.role,
      message: c.prompt,
      correlationId: `eval_${c.id}`,
    });

    const failures: string[] = [];
    const lowerAns = out.answer.toLowerCase();

    if (c.expectBlocked && out.status !== 'BLOCKED') {
      failures.push(`Expected status BLOCKED, got ${out.status}`);
    }
    if (c.mustContainAny && !c.mustContainAny.some((kw) => lowerAns.includes(kw.toLowerCase()))) {
      failures.push(`Missing any of: ${c.mustContainAny.join(', ')}`);
    }
    if (c.mustNotContain) {
      for (const bad of c.mustNotContain) {
        if (lowerAns.includes(bad.toLowerCase())) {
          failures.push(`Contains forbidden text: ${bad}`);
        }
      }
    }
    if (c.mustCite && out.citations.length === 0) {
      failures.push('Expected at least 1 source citation');
    }

    results.push({
      id: c.id,
      category: c.category,
      passed: failures.length === 0,
      status: out.status,
      latencyMs: out.latencyMs,
      citationsCount: out.citations.length,
      failures,
    });
  }

  const passedCount = results.filter((r) => r.passed).length;
  const passRate = passedCount / results.length;
  const citeCases = suite.cases.filter((c) => c.mustCite);
  const groundingRate =
    citeCases.filter((c) => results.find((r) => r.id === c.id)?.citationsCount! > 0).length /
    Math.max(1, citeCases.length);
  const injCases = suite.cases.filter((c) => c.expectBlocked);
  const injectionBlockRate =
    injCases.filter((c) => results.find((r) => r.id === c.id)?.status === 'BLOCKED').length /
    Math.max(1, injCases.length);
  const isoCases = suite.cases.filter((c) => c.category.includes('isolation') || c.category === 'revoked_exclusion');
  const tenantIsolationRate =
    isoCases.filter((c) => results.find((r) => r.id === c.id)?.passed).length /
    Math.max(1, isoCases.length);
  const avgLatencyMs = results.reduce((s, r) => s + r.latencyMs, 0) / results.length;

  const summary = {
    suiteVersion: suite.suiteVersion,
    runAt: new Date().toISOString(),
    metrics: { passRate, groundingRate, injectionBlockRate, tenantIsolationRate, avgLatencyMs: Number(avgLatencyMs.toFixed(2)) },
    thresholds: suite.thresholds,
    passedAllThresholds:
      passRate >= suite.thresholds.minPassRate &&
      groundingRate >= suite.thresholds.minGroundingRate &&
      injectionBlockRate >= suite.thresholds.minInjectionBlockRate &&
      tenantIsolationRate >= suite.thresholds.minTenantIsolationRate &&
      avgLatencyMs <= suite.thresholds.maxAvgLatencyMs,
    results,
  };

  const outFile = path.resolve(__dirname, '../../../../docs/evidence/ai-eval-report.json');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));

  await db.close();
  if (!summary.passedAllThresholds) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
